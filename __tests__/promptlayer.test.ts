import { strToU8, zipSync } from 'fflate'
import Handlebars from 'handlebars'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type Agent,
  createManagementApi,
  type ManagementApi,
  type Plan,
  RequestRefused,
} from '../scripts/promptlayer/api'
import { readArchive } from '../scripts/promptlayer/archive'
import { runImport } from '../scripts/promptlayer/import'
import { Converter, NeedsManualFix, readMessages } from '../scripts/promptlayer/templates'

const free = { name: 'Free', agentCount: 0, agentLimit: 3, promptLimitPerAgent: 3 }

class FakeApi implements ManagementApi {
  plan: Plan | undefined = { ...free }
  environments = [{ name: 'Development' }]
  key = { scopes: ['prompts:read', 'prompts:write'] }
  records: Agent[] = []
  drafts = new Map<string, string>()
  versions = new Map<string, [string, string][]>()
  async fetchProject() {
    return { name: 'Main', plan: this.plan, environments: this.environments, key: this.key }
  }
  async fetchAgents() {
    return this.records
  }
  async fetchLatestName(id: string) {
    return this.versions.get(id)?.at(-1)?.[0]
  }
  async fetchDrafts(id: string) {
    const content = this.drafts.get(id)
    return content === undefined ? [] : [{ id: `draft-${id}`, content }]
  }
  async createAgent(name: string) {
    const id = `a${this.records.length}`
    this.records.push({ id, name, prompts: [] })
    if (this.plan) this.plan.agentCount++
    return id
  }
  async createPrompt(agentId: string, name: string, content: string) {
    const agent = this.records.find((a) => a.id === agentId)
    if (!agent) throw new Error('unknown agent')
    const id = `p${this.versions.size}`
    agent.prompts.push({ name, id, latestVersion: null })
    this.versions.set(id, [])
    this.drafts.set(id, content)
    return { id, draftId: `draft-${id}` }
  }
  async publish(id: string, versionName: string, input: { draftId: string } | { content: string }) {
    const prompt = this.records.flatMap((a) => a.prompts).find((p) => p.id === id)
    const versions = this.versions.get(id)
    const content = 'draftId' in input ? this.drafts.get(id) : input.content
    if (!prompt || !versions || !content) throw new Error('missing prompt or content')
    if ('draftId' in input) expect(input.draftId).toBe(`draft-${id}`)
    this.drafts.delete(id)
    prompt.latestVersion = versions.push([versionName, content])
  }
  async saveDraft(id: string, content: string) {
    this.drafts.set(id, content)
  }
  contents() {
    return Object.fromEntries(
      this.records.map((a) => [
        a.name,
        Object.fromEntries(a.prompts.map((p) => [p.name, this.drafts.get(p.id) ?? this.versions.get(p.id)])),
      ]),
    )
  }
}

function version(id: number, number: number, text: string, template = {}) {
  return {
    id: `${id}-${number}`,
    prompt_id: id,
    number,
    prompt_template: { type: 'completion', content: [{ type: 'text', text }], ...template },
  }
}
function chat(id: number, number: number, ...messages: [string, string][]) {
  return version(id, number, '', {
    type: 'chat',
    messages: messages.map(([role, text]) => ({ role, content: [{ text }] })),
  })
}
function registry(...names: string[]) {
  return names.map((prompt_name, i) => ({ id: i + 1, prompt_name }))
}
function zip(tables: Record<string, unknown>) {
  return zipSync(
    Object.fromEntries(
      Object.entries(tables).map(([name, rows]) => [`export/${name}.json`, strToU8(JSON.stringify(rows))]),
    ),
  )
}

const simple = { 'prompts/prompt_registry': registry('a'), 'prompts/prompt_versions': [version(1, 1, 'text')] }
async function run(
  api: FakeApi,
  tables: Record<string, unknown> = simple,
  options: { workspace?: string; dryRun?: boolean; answer?: boolean } = {},
) {
  const lines: string[] = []
  const confirm = vi.fn(async () => options.answer ?? true)
  const code = await runImport(async () => api, {
    ...options,
    readZip: async () => zip(tables),
    log: (line) => lines.push(line),
    confirm,
  })
  return { code, output: lines.join('\n'), confirm }
}

describe('PromptLayer templates', () => {
  function convert(text: string, format = 'f-string', declared: string[] = []) {
    const notes: string[] = []
    const blocks =
      readMessages({ template: text, template_format: format, input_variables: declared }, notes).get('') ?? []
    return { text: new Converter([]).convert(blocks, notes), notes }
  }
  it.each([
    ['Hi {name}', 'Hi {{name}}'],
    ['Hi {user.name}', 'Hi {{user.name}}'],
    ['Use {{"a": 1}}', 'Use {"a": 1}'],
    ['Use {"a": {"b": 1}}', 'Use {"a": {"b": 1}}'],
    ['{{"a": {x}}}', '{"a": {{x}} }'],
    ['{{{x}}}', '{ {{x}} }'],
    ['{{{{x}}}}', '\\{{x}}'],
    ['\\{x}', '\\\\{{x}}'],
    ['{log}', '{{this.log}}'],
  ])('converts %s', (text, expected) => expect(convert(text).text).toBe(expected))
  it('recognizes declared doubled variables when the format is not stated', () => {
    expect(convert('{{my-var}}', '', ['my-var']).text).toBe('{{my-var}}')
  })
  it('keeps an escaped name as text in an f-string, even when a variable has that name', () => {
    expect(convert('Form: {{answer}}. Draft: {answer}', 'f-string', ['answer']).text).toBe(
      'Form: {answer}. Draft: {{answer}}',
    )
  })
  it.each(['{price:.2f}', '{items[0]}', '{this}'])('warns about literal %s', (text) => {
    const result = convert(text)
    expect(result.text).toBe(text)
    expect(result.notes).toHaveLength(1)
  })
  it('flags a backslash before literal braces', () => expect(() => convert('\\{{{{x}}}}')).toThrow(NeedsManualFix))
  it('converts plain Jinja variables', () =>
    expect(convert('Hi {{ user.name }}', 'jinja2').text).toBe('Hi {{user.name}}'))
  it.each([
    ['{% if a %}yes{% elif b %}maybe{% else %}no{% endif %}', { b: true }, 'maybe'],
    ['{% if a %}yes{% elif not b %}not b{% else %}no{% endif %}', {}, 'not b'],
    ['{% if not a %}no a{% else %}a{% endif %}', {}, 'no a'],
    ['{% if log %}{{ log }}{% endif %}', { log: 'x' }, 'x'],
    [
      '{% for item in items %}{{ item.name }} at {{ company }}. {% endfor %}',
      { company: 'Acme', items: [{ name: 'a' }, { name: 'b' }] },
      'a at Acme. b at Acme. ',
    ],
    ['{% for item in items %}{{ item }}{% else %}none{% endfor %}', { items: [] }, 'none'],
    [
      '{% for group in groups %}{% for item in group.items %}{{ group.name }}{{ item }}{% if flag %}!{% endif %}{% endfor %}{% endfor %}',
      { flag: true, groups: [{ name: 'g', items: [1, 2] }] },
      'g1!g2!',
    ],
    ['{% for item in items %}{% endfor %}{{ item }}', { item: 'outside', items: [1] }, 'outside'],
    ['{% if items.0 %}first{% endif %}', { items: [1] }, 'first'],
    [
      '{% for item in groups.0 %}{{ item }}{{ names.0 }}{{ users.1.name }} {% endfor %}',
      { groups: [[1, 2]], names: ['a'], users: [{}, { name: 'b' }] },
      '1ab 2ab ',
    ],
  ])('converts Jinja logic %s', (text, data, expected) => {
    const { text: template, notes } = convert(text, 'jinja2')
    expect(Handlebars.compile(template, { noEscape: true })(data)).toBe(expected)
    expect(notes).toEqual(['Jinja2 if and for blocks were converted to Handlebars. Test the result'])
  })
  it.each([
    ['{{ items.0 }} {{ items.1.name }}', '{{items.[0]}} {{items.[1].name}}', 'a b'],
    ['{# note #}Hi{##}', '{{!-- note --}}Hi{{!----}}', 'Hi'],
    ['{# two\nlines #}Hi', '{{!-- two\nlines --}}Hi', 'Hi'],
  ])('converts Jinja %s', (text, template, expected) => {
    const result = convert(text, 'jinja2')
    expect(result).toEqual({ text: template, notes: [] })
    expect(Handlebars.compile(template, { noEscape: true })({ items: ['a', { name: 'b' }] })).toBe(expected)
  })
  it.each([
    '{% if a == 1 %}b{% endif %}',
    '{% if True %}b{% endif %}',
    '{% if a %}b',
    '{% endif %}',
    '{% if a %}b{% endfor %}',
    '{% for key, value in items %}{% endfor %}',
    '{% for item in items %}{{ loop.index }}{% endfor %}',
    '{% for log in logs %}{% endfor %}',
    '{% set a = 1 %}',
    '{%- if a -%}b{%- endif -%}',
    '{{ a | upper }}',
    '{{ items..0 }}',
    '{# open',
    '{#- note -#}',
    '{# a --}} b #}',
    '{# a --~}} b #}',
  ])('flags Jinja logic %s', (text) => {
    expect(() => convert(text, 'jinja2')).toThrow(NeedsManualFix)
  })
})

describe('PromptLayer import', () => {
  it('imports folders, repeated chat roles, labels, archived versions and deduplicated version history', async () => {
    const api = new FakeApi()
    const { code } = await run(api, {
      'prompts/folders': [{ id: 7, location: 'support/bots' }],
      'prompts/prompt_registry': [
        { id: 1, prompt_name: 'router', folder_id: 7 },
        { id: 2, prompt_name: 'greeting' },
        { id: 3, prompt_name: 'old', deleted: true },
        { id: 4, prompt_name: 'shelved' },
      ],
      'prompts/prompt_versions': [
        chat(1, 2, ['system', 'Be kind'], ['user', '{question}'], ['user', 'Now']),
        chat(1, 1, ['system', 'Be kind'], ['user', 'Q: {question}']),
        { ...version(2, 1, 'Hello'), archived: true },
        { ...version(2, 2, 'Hello {name}'), commit_message: 'Add\nname' },
        version(3, 1, 'Gone'),
        { ...version(4, 1, 'Shelved'), archived: true },
      ],
      'prompts/prompt_labels': [{ prompt_version_id: '1-2', name: 'prod' }],
    })
    expect(code).toBe(0)
    expect(api.contents()).toEqual({
      'support/bots': {
        'router (system)': [['PromptLayer v1 [prod]', 'Be kind']],
        'router (user)': [
          ['PromptLayer v1', 'Q: {{question}}'],
          ['PromptLayer v2 [prod]', '{{question}}'],
        ],
        'router (user 2)': [['PromptLayer v2 [prod]', 'Now']],
      },
      PromptLayer: {
        greeting: [
          ['PromptLayer v1', 'Hello'],
          ['PromptLayer v2: Add name', 'Hello {{name}}'],
        ],
        shelved: [['PromptLayer v1', 'Shelved']],
      },
    })
  })
  it('inlines latest, version-pinned, label-pinned and standalone snippets', async () => {
    const api = new FakeApi()
    const { output } = await run(api, {
      'prompts/prompt_registry': registry('main', 'tone'),
      'prompts/prompt_versions': [
        version(1, 1, '@@@tone@@@ @@@tone@version_number:1@@@ @@@tone@label:prod@@@ @@@footer@@@'),
        version(2, 1, 'Be calm.'),
        version(2, 2, 'Be {mood}.'),
      ],
      'prompts/prompt_labels': [{ prompt_version_id: '2-1', name: 'prod' }],
      'snippets/snippets': [
        { id: 9, prompt_id: 2, name: 'tone' },
        { id: 10, name: 'footer', content: 'Bye.' },
        { id: 11, name: 'unused', content: '?' },
      ],
    })
    expect(api.contents()).toEqual({
      PromptLayer: { main: [['PromptLayer v1', 'Be {{mood}}. Be calm. Be calm. Bye.']] },
    })
    expect(output).toContain('unused: it is a snippet that no prompt uses')
  })
  it('preserves unsupported text as drafts and leaves them alone on rerun', async () => {
    const api = new FakeApi()
    const tables = {
      'prompts/prompt_registry': registry('logic', 'missing', 'cycle'),
      'prompts/prompt_versions': [
        version(1, 1, '{% if a == 1 %}b{% endif %}', { template_format: 'jinja2' }),
        version(2, 1, '@@@nowhere@@@'),
        version(3, 1, '@@@cycle@@@'),
      ],
    }
    await run(api, tables)
    expect(api.contents()).toEqual({
      PromptLayer: { logic: '{% if a == 1 %}b{% endif %}', missing: '@@@nowhere@@@', cycle: '@@@cycle@@@' },
    })
    expect((await run(api, tables)).confirm).not.toHaveBeenCalled()
  })
  it('names the label of a skipped version', async () => {
    const { output } = await run(new FakeApi(), {
      ...simple,
      'prompts/prompt_versions': [
        version(1, 1, '{% if a == 1 %}b{% endif %}', { template_format: 'jinja2' }),
        version(1, 2, 'text'),
      ],
      'prompts/prompt_labels': [{ prompt_version_id: '1-1', name: 'prod' }],
    })
    expect(output).toContain('version 1 [prod] is not imported: it uses the Jinja2 statement {% if a == 1 %}')
  })
  it('imports a message that the latest version does not have', async () => {
    const api = new FakeApi()
    const { output } = await run(api, {
      ...simple,
      'prompts/prompt_versions': [
        chat(1, 1, ['system', 's'], ['user', 'u']),
        chat(1, 2, ['system', 's'], ['user', 'u 2']),
        chat(1, 3, ['system', 's 3']),
      ],
      'prompts/prompt_labels': [{ prompt_version_id: '1-2', name: 'prod' }],
    })
    expect(output).toContain('the latest version does not have a (user). Version 2 [prod] was the last with it')
    expect(api.contents()).toEqual({
      PromptLayer: {
        'a (system)': [
          ['PromptLayer v1 [prod]', 's'],
          ['PromptLayer v3', 's 3'],
        ],
        'a (user)': [
          ['PromptLayer v1', 'u'],
          ['PromptLayer v2 [prod]', 'u 2'],
        ],
      },
    })
  })
  it('imports the older versions before the draft of the latest one, and adds the draft once', async () => {
    const api = new FakeApi()
    const tables = {
      ...simple,
      'prompts/prompt_versions': [version(1, 1, 'Hello'), version(1, 2, '@@@nowhere@@@')],
    }
    vi.spyOn(api, 'saveDraft').mockRejectedValueOnce(new Error('connection lost'))
    await expect(run(api, tables)).rejects.toThrow('connection lost')
    await run(api, tables)
    expect(api.versions.get('p0')).toEqual([['PromptLayer v1', 'Hello']])
    expect(api.drafts.get('p0')).toBe('@@@nowhere@@@')
    expect((await run(api, tables)).confirm).not.toHaveBeenCalled()
  })
  it('imports the older versions when the latest version has no text', async () => {
    const api = new FakeApi()
    const { output } = await run(api, {
      ...simple,
      'prompts/prompt_versions': [version(1, 1, 'Hello'), version(1, 2, ' ')],
    })
    expect(output).toContain('the latest version does not have a. Version 1 was the last with it')
    expect(api.contents()).toEqual({ PromptLayer: { a: [['PromptLayer v1', 'Hello']] } })
  })
  it('counts agents outside this project and skips whole chats that do not fit', async () => {
    const api = new FakeApi()
    api.plan = { ...free, agentCount: 2 }
    const { output } = await run(api, {
      'prompts/folders': [{ id: 7, location: 'second' }],
      'prompts/prompt_registry': [
        ...registry('pair', 'too big', 'single'),
        { id: 4, prompt_name: 'elsewhere', folder_id: 7 },
      ],
      'prompts/prompt_versions': [
        chat(1, 1, ['system', 'a'], ['user', 'b']),
        chat(2, 1, ['system', 'a'], ['user', 'b']),
        version(3, 1, 'c'),
        version(4, 1, 'd'),
      ],
    })
    expect(api.records).toHaveLength(1)
    expect(api.records[0].prompts.map((p) => p.name)).toEqual(['pair (system)', 'pair (user)', 'single'])
    expect(output).toContain('no room for 2 PromptLayer prompt(s):\n  too big\n  second/elsewhere\n')
  })
  it('treats a limit of 0 as unlimited', async () => {
    const api = new FakeApi()
    api.plan = { ...free, agentLimit: 0, promptLimitPerAgent: 0 }
    const names = Array.from({ length: 30 }, (_, i) => `p${i}`)
    await run(api, {
      'prompts/prompt_registry': registry(...names),
      'prompts/prompt_versions': names.map((_, i) => version(i + 1, 1, 'text')),
    })
    expect(api.versions.size).toBe(30)
  })
  it('stops before reading project prompts if the plan or environment is missing', async () => {
    const api = new FakeApi()
    const readZip = async () => zip(simple)
    const fetchAgents = vi.spyOn(api, 'fetchAgents')
    const options = { readZip, confirm: async () => true }
    api.plan = undefined
    await expect(runImport(async () => api, options)).rejects.toThrow('plan limits')
    api.plan = free
    api.environments = []
    await expect(runImport(async () => api, options)).rejects.toThrow('no environments')
    expect(fetchAgents).not.toHaveBeenCalled()
  })
  it('previews offline even if a management key is available', async () => {
    const connect = vi.fn(async () => new FakeApi())
    const confirm = vi.fn(async () => true)
    const log = vi.fn()
    await runImport(connect, { readZip: async () => zip(simple), dryRun: true, log, confirm })
    expect(connect).not.toHaveBeenCalled()
    expect(confirm).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledWith(expect.stringContaining('1 prompt(s), 1 version(s)'))
    expect(log).toHaveBeenCalledWith(expect.stringContaining('Offline preview'))
  })
  it('never writes on dry run or declined confirmation', async () => {
    const api = new FakeApi()
    expect((await run(api, simple, { dryRun: true })).confirm).not.toHaveBeenCalled()
    expect((await run(api, simple, { answer: false })).code).toBe(1)
    expect(api.records).toEqual([])
  })
  it.each([1, 3])('resumes an import that stopped at publish %i without duplicates', async (failing) => {
    const api = new FakeApi()
    const tables = { ...simple, 'prompts/prompt_versions': [1, 2, 3].map((n) => version(1, n, `text ${n}`)) }
    const publish = api.publish.bind(api)
    const spy = vi.spyOn(api, 'publish')
    for (let call = 1; call < failing; call++) spy.mockImplementationOnce(publish)
    spy.mockRejectedValueOnce(new Error('connection lost'))
    await expect(run(api, tables)).rejects.toThrow('Run the same command again to continue')
    await run(api, tables)
    expect(api.contents()).toEqual({ PromptLayer: { a: [1, 2, 3].map((n) => [`PromptLayer v${n}`, `text ${n}`]) } })
  })
  it('continues the other messages after the user publishes a fixed draft', async () => {
    const api = new FakeApi()
    const tables = {
      ...simple,
      'prompts/prompt_versions': [1, 2, 3].map((n) => chat(1, n, ['user', '@@@nowhere@@@'], ['system', `text ${n}`])),
    }
    const publish = api.publish.bind(api)
    vi.spyOn(api, 'publish').mockImplementationOnce(publish).mockRejectedValueOnce(new Error('connection lost'))
    await expect(run(api, tables)).rejects.toThrow('connection lost')
    await api.publish('p0', 'Fixed', { draftId: 'draft-p0' })
    await run(api, tables)
    expect(api.contents()).toEqual({
      PromptLayer: {
        'a (user)': [['Fixed', '@@@nowhere@@@']],
        'a (system)': [1, 2, 3].map((n) => [`PromptLayer v${n}`, `text ${n}`]),
      },
    })
  })
  it('does not publish into a prompt without a version that it did not create', async () => {
    const api = new FakeApi()
    await api.createPrompt(await api.createAgent('PromptLayer'), 'a', 'mine')
    expect((await run(api)).output).toContain('exists in Raison without a version')
    expect(api.contents()).toEqual({ PromptLayer: { a: 'mine' } })
  })
  it('stops a live run before it asks when the key is read-only', async () => {
    const api = new FakeApi()
    api.key = { scopes: ['prompts:read'] }
    expect((await run(api, simple, { dryRun: true })).code).toBe(0)
    await expect(run(api)).rejects.toThrow('read-only')
    expect(api.records).toEqual([])
  })
  it('does not say that a rerun continues after Raison refused a request', async () => {
    const api = new FakeApi()
    vi.spyOn(api, 'createAgent').mockRejectedValueOnce(new RequestRefused('Raison answered 403: Agent limit reached'))
    const failure = await run(api).catch((error) => error)
    expect(failure.message).toContain('Agent limit reached\nThe import is not complete. Fix this problem')
    expect(failure.message).not.toContain('to continue')
  })
  it('explains a ZIP that is too large to read', async () => {
    const tooLarge = Object.assign(new Error('File size is greater than 2 GiB'), { code: 'ERR_FS_FILE_TOO_LARGE' })
    const options = { readZip: () => Promise.reject(tooLarge), confirm: async () => true, log: () => {} }
    await expect(runImport(async () => new FakeApi(), options)).rejects.toThrow(
      'prompts, snippets and identity folders',
    )
  })
  it('leaves unrelated prompts unchanged', async () => {
    const api = new FakeApi()
    const agent = await api.createAgent('PromptLayer')
    const { id, draftId } = await api.createPrompt(agent, 'a', 'mine')
    await api.publish(id, 'My version', { draftId })
    expect((await run(api)).output).toContain('already exists in Raison')
    expect(api.contents()).toEqual({ PromptLayer: { a: [['My version', 'mine']] } })
  })
  it('isolates unreadable templates', async () => {
    const api = new FakeApi()
    const { output } = await run(api, {
      'prompts/prompt_registry': registry('bad', 'good'),
      'prompts/prompt_versions': [{ prompt_id: 1, number: 1, prompt_template: null }, version(2, 1, 'text')],
    })
    expect(output).toContain('bad: its data has an unknown shape')
    expect(api.contents()).toEqual({ PromptLayer: { good: [['PromptLayer v1', 'text']] } })
  })
  it('requires an explicit choice between workspaces and accepts names', async () => {
    const api = new FakeApi()
    const tables = {
      'identity/workspaces': [
        { id: 1, name: 'One' },
        { id: 2, name: 'Two' },
      ],
      'prompts/prompt_registry': registry('a', 'b').map((p) => ({ ...p, workspace_id: p.id })),
      'prompts/prompt_versions': [version(1, 1, 'text'), version(2, 1, 'text')],
    }
    await expect(run(api, tables)).rejects.toThrow('1 (One), 2 (Two)')
    const chooseWorkspace = vi.fn(async () => '1')
    const log = vi.fn()
    await runImport(async () => api, {
      readZip: async () => zip(tables),
      dryRun: true,
      chooseWorkspace,
      log,
      confirm: async () => false,
    })
    expect(chooseWorkspace).toHaveBeenCalledWith([
      { id: '1', name: 'One' },
      { id: '2', name: 'Two' },
    ])
    expect(log).toHaveBeenCalledWith(expect.stringContaining('a: 1 version'))
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('b: 1 version'))
    await run(api, tables, { workspace: 'Two' })
    expect(api.contents()).toEqual({ PromptLayer: { b: [['PromptLayer v1', 'text']] } })
  })
  it('rejects prompts without a workspace in a multi-workspace ZIP before requesting a key', async () => {
    const connect = vi.fn(async () => new FakeApi())
    const readZip = async () =>
      zip({
        ...simple,
        'identity/workspaces': [{ id: 1 }, { id: 2 }],
        'prompts/prompt_registry': [
          { id: 1, prompt_name: 'A', workspace_id: 1 },
          { id: 2, prompt_name: 'B' },
        ],
      })
    await expect(runImport(connect, { readZip, workspace: '1', confirm: async () => true })).rejects.toThrow(
      'no workspace ID',
    )
    expect(connect).not.toHaveBeenCalled()
  })
  it('rejects unassigned snippets when prompt rows alone identify multiple workspaces', () => {
    const data = zip({
      'prompts/prompt_registry': registry('a', 'b').map((p) => ({ ...p, workspace_id: p.id })),
      'snippets/snippets': [{ id: 3, name: 'unknown', content: 'text' }],
    })
    expect(() => readArchive(data)).toThrow('no workspace ID')
  })
  it('rejects missing registries and malformed tables', () => {
    expect(() => readArchive(zip({}))).toThrow('Expected one')
    expect(() => readArchive(zip({ 'prompts/prompt_registry': [null] }))).toThrow('list of records')
  })
})

describe('Management API', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })
  it('uses HTTPS except on loopback', () => {
    expect(() => createManagementApi('key', 'https://api.raison.ist')).not.toThrow()
    expect(() => createManagementApi('key', 'http://localhost:5173')).not.toThrow()
    expect(() => createManagementApi('key', 'http://api.raison.ist')).toThrow('https://')
  })
  it('marks only the requests that Raison refused', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
    vi.stubGlobal('fetch', fetch)
    const api = createManagementApi('key')
    await expect(api.createAgent('agent')).rejects.toBeInstanceOf(RequestRefused)
    await expect(api.createAgent('agent')).rejects.not.toBeInstanceOf(RequestRefused)
  })
  it('refuses redirects and does not retry uncertain writes', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 302 }))
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
    vi.stubGlobal('fetch', fetch)
    const api = createManagementApi('key')
    await expect(api.fetchProject()).rejects.toThrow('302')
    await expect(api.createAgent('agent')).rejects.toThrow('500')
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(fetch).toHaveBeenCalledWith(
      'https://api.raison.ist/v1/manage/project',
      expect.objectContaining({ redirect: 'manual' }),
    )
  })
})
