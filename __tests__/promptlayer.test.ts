import { setTimeout as wait } from 'node:timers/promises'
import { strToU8, zipSync } from 'fflate'
import Handlebars from 'handlebars'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type Agent, createManagementApi, type ManagementApi, type Plan, RequestRefused } from '../importers/api'
import { readArchive } from '../importers/promptlayer/archive'
import { runImport } from '../importers/promptlayer/import'
import { buildVersionName } from '../importers/promptlayer/plan'
import { Converter, NeedsManualFix, readMessages } from '../importers/promptlayer/templates'

vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn(async () => {}) }))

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

function buildVersion(id: number, number: number, text: string, template = {}) {
  return {
    id: `${id}-${number}`,
    prompt_id: id,
    number,
    prompt_template: { type: 'completion', content: [{ type: 'text', text }], ...template },
  }
}
function buildChat(id: number, number: number, ...messages: [string, string][]) {
  return buildVersion(id, number, '', {
    type: 'chat',
    messages: messages.map(([role, text]) => ({ role, content: [{ text }] })),
  })
}
function buildRegistry(...names: string[]) {
  return names.map((prompt_name, i) => ({ id: i + 1, prompt_name }))
}
function zip(tables: Record<string, unknown>) {
  return zipSync(
    Object.fromEntries(
      Object.entries(tables).map(([name, rows]) => [`export/${name}.json`, strToU8(JSON.stringify(rows))]),
    ),
  )
}

const simple = {
  'prompts/prompt_registry': buildRegistry('a'),
  'prompts/prompt_versions': [buildVersion(1, 1, 'text')],
}
async function run(
  api: FakeApi,
  tables: Record<string, unknown> = simple,
  options: { workspace?: string; dryRun?: boolean; includeArchived?: boolean; answer?: boolean } = {},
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
    'user.this',
    'user.true',
    'user.false',
    'user.null',
    'user.undefined',
    'user.null.this',
    'user.nullable',
    'user.else',
    'else.name',
    'log.name',
  ])('keeps the reserved words in %s readable for Handlebars', (path) => {
    const data = path.split('.').reduceRight<unknown>((value, key) => ({ [key]: value }), 'x') as object
    function render(text: string, format: string) {
      return Handlebars.compile(convert(text, format).text, { noEscape: true })({ ...data, items: [1] })
    }
    expect(render(`{${path}}`, 'f-string')).toBe('x')
    expect(render(`{{ ${path} }}`, 'jinja2')).toBe('x')
    expect(render(`{% if ${path} %}{{ ${path} }}{% endif %}`, 'jinja2')).toBe('x')
    expect(render(`{% for item in items %}{{ ${path} }}{% endfor %}`, 'jinja2')).toBe('x')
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
    '{{ None }}',
    '{{ none }}',
    '{{ True }}',
    '{{ true }}',
    '{{ False }}',
    '{{ false }}',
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
        buildChat(1, 2, ['system', 'Be kind'], ['user', '{question}'], ['user', 'Now']),
        buildChat(1, 1, ['system', 'Be kind'], ['user', 'Q: {question}']),
        { ...buildVersion(2, 1, 'Hello'), archived: true },
        { ...buildVersion(2, 2, 'Hello {name}'), commit_message: 'Add\nname' },
        buildVersion(3, 1, 'Gone'),
        { ...buildVersion(4, 1, 'Shelved'), archived: true },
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
      'prompts/prompt_registry': buildRegistry('main', 'tone'),
      'prompts/prompt_versions': [
        buildVersion(1, 1, '@@@tone@@@ @@@tone@version_number:1@@@ @@@tone@label:prod@@@ @@@footer@@@'),
        buildVersion(2, 1, 'Be calm.'),
        buildVersion(2, 2, 'Be {mood}.'),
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
  it.each([
    ['its registry prompt, by prompt ID', { id: 9, prompt_id: 2, name: 'tone', content: 'Gone' }],
    ['its registry prompt, by ID and name', { id: 2, name: 'tone', content: 'Gone' }],
    ['its own row', { id: 9, name: 'tone', content: 'Gone', deleted: true }],
  ])('ignores a snippet that is deleted in %s', async (_, snippet) => {
    const tables = {
      'prompts/prompt_registry': [...buildRegistry('main'), { id: 2, prompt_name: 'tone', deleted: true }],
      'prompts/prompt_versions': [buildVersion(1, 1, '@@@tone@@@')],
      'snippets/snippets': [snippet],
    }
    const missing = new FakeApi()
    const { output } = await run(missing, tables)
    expect(missing.contents()).toEqual({ PromptLayer: { main: '@@@tone@@@' } })
    expect(output).toContain('snippet @@@tone@@@ was not found in the export')

    const replaced = new FakeApi()
    await run(replaced, { ...tables, 'snippets/snippets': [snippet, { id: 10, name: 'tone', content: 'Live' }] })
    expect(replaced.contents()).toEqual({ PromptLayer: { main: [['PromptLayer v1', 'Live']] } })
  })
  it('keeps a snippet whose own ID matches an unrelated deleted prompt', async () => {
    const api = new FakeApi()
    await run(api, {
      'prompts/prompt_registry': [...buildRegistry('main'), { id: 2, prompt_name: 'old', deleted: true }],
      'prompts/prompt_versions': [buildVersion(1, 1, '@@@tone@@@')],
      'snippets/snippets': [{ id: 2, name: 'tone', content: 'Live' }],
    })
    expect(api.contents()).toEqual({ PromptLayer: { main: [['PromptLayer v1', 'Live']] } })
  })
  it('preserves unsupported text as drafts and leaves them alone on rerun', async () => {
    const api = new FakeApi()
    const tables = {
      'prompts/prompt_registry': buildRegistry('logic', 'missing', 'cycle'),
      'prompts/prompt_versions': [
        buildVersion(1, 1, '{% if a == 1 %}b{% endif %}', { template_format: 'jinja2' }),
        buildVersion(2, 1, '@@@nowhere@@@'),
        buildVersion(3, 1, '@@@cycle@@@'),
      ],
    }
    await run(api, tables)
    expect(api.contents()).toEqual({
      PromptLayer: { logic: '{% if a == 1 %}b{% endif %}', missing: '@@@nowhere@@@', cycle: '@@@cycle@@@' },
    })
    expect((await run(api, tables)).confirm).not.toHaveBeenCalled()
  })
  it('leaves out archived versions that are newer than the last active one', async () => {
    const api = new FakeApi()
    const versions = [
      { ...buildVersion(1, 1, 'Old'), archived: true },
      buildVersion(1, 2, 'Live'),
      { ...buildVersion(1, 3, 'Retired'), archived: true },
      { ...buildVersion(1, 4, ''), archived: true, prompt_template: null },
    ]
    const tables = {
      ...simple,
      'prompts/prompt_versions': versions,
      'prompts/prompt_labels': [{ prompt_version_id: '1-3', name: 'beta' }],
    }
    const { output } = await run(api, tables)
    const live = [
      ['PromptLayer v1', 'Old'],
      ['PromptLayer v2', 'Live'],
    ]
    expect(api.contents()).toEqual({ PromptLayer: { a: live } })
    expect(output).toContain('version 3 [beta] is not imported: it is archived and newer than the last active version')
    expect(output).toContain('version 4 is not imported: it is archived')

    // A rerun picks up a version that is active again.
    await run(api, { ...tables, 'prompts/prompt_versions': [...versions.slice(0, 2), buildVersion(1, 3, 'Back')] })
    expect(api.contents()).toEqual({ PromptLayer: { a: [...live, ['PromptLayer v3 [beta]', 'Back']] } })
  })
  it('imports newer archived versions when asked, on the first run or a later one', async () => {
    const tables = {
      ...simple,
      'prompts/prompt_versions': [
        buildVersion(1, 1, 'Live'),
        { ...buildVersion(1, 2, 'Retired'), archived: true },
        { ...buildVersion(1, 3, 'Newest'), archived: true },
      ],
    }
    const all = [
      ['PromptLayer v1', 'Live'],
      ['PromptLayer v2', 'Retired'],
      ['PromptLayer v3', 'Newest'],
    ]
    const first = new FakeApi()
    const { output } = await run(first, tables, { includeArchived: true })
    expect(first.contents()).toEqual({ PromptLayer: { a: all } })
    expect(output).toContain('note: version 3 is archived, but is imported as the latest version')
    expect(output).not.toContain('is not imported: it is archived')

    const later = new FakeApi()
    expect((await run(later, tables)).output).toContain('Use --include-archived to import it')
    expect(later.contents()).toEqual({ PromptLayer: { a: all.slice(0, 1) } })
    await run(later, tables, { includeArchived: true })
    expect(later.contents()).toEqual({ PromptLayer: { a: all } })
  })
  it('skips a damaged older version but stops at a damaged latest one', async () => {
    const api = new FakeApi()
    const damaged = { prompt_template: null }
    const { output } = await run(api, {
      'prompts/prompt_registry': buildRegistry('older', 'latest'),
      'prompts/prompt_versions': [
        { ...buildVersion(1, 1, ''), ...damaged },
        buildVersion(1, 2, 'Fine'),
        buildVersion(2, 1, 'Fine'),
        { ...buildVersion(2, 2, ''), ...damaged },
      ],
    })
    expect(api.contents()).toEqual({ PromptLayer: { older: [['PromptLayer v2', 'Fine']] } })
    expect(output).toContain('note: version 1 is not imported: its data has an unknown shape')
    expect(output).toContain('\n  latest: its data has an unknown shape')
  })
  it('saves a prompt that uses a damaged snippet as a draft', async () => {
    const api = new FakeApi()
    const { output } = await run(api, {
      'prompts/prompt_registry': [...buildRegistry('main'), { id: 2, prompt_name: 'tone', is_snippet: true }],
      'prompts/prompt_versions': [
        buildVersion(1, 1, 'Hi @@@tone@@@'),
        { ...buildVersion(2, 1, ''), prompt_template: null },
      ],
    })
    expect(api.contents()).toEqual({ PromptLayer: { main: 'Hi @@@tone@@@' } })
    expect(output).toContain('snippet @@@tone@@@ has an unknown shape')
    expect(output).not.toContain('no prompt uses')
  })
  it('does not cut an emoji in half at the end of a version name', () => {
    const name = buildVersionName({ number: 1, content: '', labels: [], message: `${'x'.repeat(83)}😀😀` })
    expect(name).toBe(`PromptLayer v1: ${'x'.repeat(83)}`)
    const fits = buildVersionName({ number: 1, content: '', labels: [], message: `${'x'.repeat(82)}😀😀` })
    expect(fits).toBe(`PromptLayer v1: ${'x'.repeat(82)}😀`)
  })
  it('names the label of a skipped version', async () => {
    const { output } = await run(new FakeApi(), {
      ...simple,
      'prompts/prompt_versions': [
        buildVersion(1, 1, '{% if a == 1 %}b{% endif %}', { template_format: 'jinja2' }),
        buildVersion(1, 2, 'text'),
      ],
      'prompts/prompt_labels': [{ prompt_version_id: '1-1', name: 'prod' }],
    })
    expect(output).toContain('version 1 [prod] is not imported: it uses the Jinja2 statement {% if a == 1 %}')
  })
  it('names the settings that a prompt loses, without their values', async () => {
    const parameters = {
      temperature: 0.7,
      max_tokens: null,
      extra_headers: { Authorization: 'secret-key' },
      response_format: { type: 'json_schema', json_schema: { name: 'Answer' } },
    }
    const settings = { metadata: { model: { provider: 'openai', name: 'gpt-4o', parameters } } }
    const { output } = await run(
      new FakeApi(),
      {
        'prompts/prompt_registry': buildRegistry('all', 'plain', 'tool'),
        'prompts/prompt_versions': [
          { ...buildVersion(1, 1, 'text', { tools: [{ type: 'function' }, { type: 'web_search' }] }), ...settings },
          { ...buildVersion(2, 1, 'old'), ...settings },
          buildVersion(2, 2, 'new'),
          buildVersion(3, 1, 'text', { tools: [], functions: [{ name: 'search' }] }),
        ],
      },
      { dryRun: true },
    )
    expect(output.match(/^ {2}.*/gm)).toEqual([
      '  all: 1 version(s)',
      '    note: the import leaves out model settings (gpt-4o, temperature, extra_headers), 2 tools and an output schema. Add them as attributes in Raison, or set them in your app',
      '  plain: 2 version(s)',
      '  tool: 1 version(s)',
      '    note: the import leaves out 1 tool. Add them as attributes in Raison, or set them in your app',
    ])
    expect(output).not.toContain('secret-key')
  })
  it('leaves out images, placeholders and tool messages, with a note for each', async () => {
    const api = new FakeApi()
    const image = { type: 'image_url', image_url: { url: 'https://example.com/a.png' } }
    const messages = [
      { role: 'user', content: [{ type: 'text', text: 'Look' }, image] },
      { role: 'placeholder', name: 'history' },
      { role: 'assistant', content: 'Searching', tool_calls: [{ id: 'call' }] },
      { role: 'tool', content: 'Tool result' },
    ]
    const { output } = await run(api, {
      ...simple,
      'prompts/prompt_versions': [buildVersion(1, 1, '', { type: 'chat', messages })],
    })
    expect(api.contents()).toEqual({
      PromptLayer: {
        'a (user)': [['PromptLayer v1', 'Look']],
        'a (assistant)': [['PromptLayer v1', 'Searching']],
      },
    })
    expect(output).toContain('note: images and other files are not imported')
    expect(output).toContain('note: a placeholder for a list of messages is not imported')
    expect(output).toContain('note: tool calls and tool results are not imported')
  })
  it('names the first environment and what the import leaves out before it asks', async () => {
    const api = new FakeApi()
    api.environments = [{ name: 'Development' }, { name: 'Production' }]
    const { output } = await run(api, simple, { answer: false })
    expect(output).toContain('Every imported version will be deployed to Development in order, oldest first.')
    expect(output).toContain(
      'Model settings, tools, output schemas, datasets and request logs are not imported.\nStopped.',
    )
  })
  it('imports a message that the latest version does not have', async () => {
    const api = new FakeApi()
    const { output } = await run(api, {
      ...simple,
      'prompts/prompt_versions': [
        buildChat(1, 1, ['system', 's'], ['user', 'u']),
        buildChat(1, 2, ['system', 's'], ['user', 'u 2']),
        buildChat(1, 3, ['system', 's 3']),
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
      'prompts/prompt_versions': [buildVersion(1, 1, 'Hello'), buildVersion(1, 2, '@@@nowhere@@@')],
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
      'prompts/prompt_versions': [buildVersion(1, 1, 'Hello'), buildVersion(1, 2, ' ')],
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
        ...buildRegistry('pair', 'too big', 'single'),
        { id: 4, prompt_name: 'elsewhere', folder_id: 7 },
      ],
      'prompts/prompt_versions': [
        buildChat(1, 1, ['system', 'a'], ['user', 'b']),
        buildChat(2, 1, ['system', 'a'], ['user', 'b']),
        buildVersion(3, 1, 'c'),
        buildVersion(4, 1, 'd'),
      ],
    })
    expect(api.records).toHaveLength(1)
    expect(api.records[0].prompts.map((p) => p.name)).toEqual(['pair (system)', 'pair (user)', 'single'])
    expect(output).toContain('no room for 2 PromptLayer prompt(s):\n  too big\n  second/elsewhere\n')
  })
  it.each(['agentLimit', 'promptLimitPerAgent'])('has no room when %s is 0', async (limit) => {
    const api = new FakeApi()
    api.plan = { ...free, [limit]: 0 }
    const { output, confirm } = await run(api)
    expect(output).toContain('no room for 1 PromptLayer prompt(s):\n  a\n')
    expect(confirm).not.toHaveBeenCalled()
    expect(api.records).toEqual([])
  })
  it('counts the prompts that an agent already has', async () => {
    const api = new FakeApi()
    const agent = await api.createAgent('PromptLayer')
    for (const name of ['x', 'y']) await api.createPrompt(agent, name, 'mine')
    const { output } = await run(api, {
      'prompts/prompt_registry': buildRegistry('fits', 'too many'),
      'prompts/prompt_versions': [buildVersion(1, 1, 'text'), buildVersion(2, 1, 'text')],
    })
    expect(api.records[0].prompts.map((p) => p.name)).toEqual(['x', 'y', 'fits'])
    expect(output).toContain('no room for 1 PromptLayer prompt(s):\n  too many\n')
  })
  it('imports new agents and prompts when the plan limits are -1', async () => {
    const api = new FakeApi()
    api.plan = { name: 'Enterprise', agentCount: 200, agentLimit: -1, promptLimitPerAgent: -1 }
    const names = Array.from({ length: 30 }, (_, i) => `p${i}`)
    const { output } = await run(api, {
      'prompts/prompt_registry': buildRegistry(...names),
      'prompts/prompt_versions': names.map((_, i) => buildVersion(i + 1, 1, 'text')),
    })
    expect(api.versions.size).toBe(30)
    expect(output).toContain('Enterprise (agents: 200 used, unlimited allowed; prompts per agent: unlimited allowed)')
  })
  it('stops before reading project prompts if the plan is not valid or the environment is missing', async () => {
    const api = new FakeApi()
    const readZip = async () => zip(simple)
    const fetchAgents = vi.spyOn(api, 'fetchAgents')
    const options = { readZip, confirm: async () => true }
    api.plan = undefined
    await expect(runImport(async () => api, options)).rejects.toThrow('plan limits')
    api.plan = { ...free, agentCount: -1 }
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
    const tables = { ...simple, 'prompts/prompt_versions': [1, 2, 3].map((n) => buildVersion(1, n, `text ${n}`)) }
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
      'prompts/prompt_versions': [1, 2, 3].map((n) =>
        buildChat(1, n, ['user', '@@@nowhere@@@'], ['system', `text ${n}`]),
      ),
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
      'prompts/prompt_registry': buildRegistry('bad', 'good'),
      'prompts/prompt_versions': [{ prompt_id: 1, number: 1, prompt_template: null }, buildVersion(2, 1, 'text')],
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
      'prompts/prompt_registry': buildRegistry('a', 'b').map((p) => ({ ...p, workspace_id: p.id })),
      'prompts/prompt_versions': [buildVersion(1, 1, 'text'), buildVersion(2, 1, 'text')],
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
      'prompts/prompt_registry': buildRegistry('a', 'b').map((p) => ({ ...p, workspace_id: p.id })),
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
  function stubFetch(...answers: [body: unknown, init?: ResponseInit][]) {
    const fetch = vi.fn<[url: string, init: RequestInit], Promise<Response>>()
    for (const [body, init] of answers) fetch.mockResolvedValueOnce(new Response(JSON.stringify(body), init))
    vi.stubGlobal('fetch', fetch)
    return fetch
  }
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    vi.mocked(wait).mockClear()
  })
  it('sends each write to its route with the key', async () => {
    const fetch = stubFetch([{ id: 'a1' }], [{ id: 'p1', draftId: 'd1' }], [{}], [{}], [{}])
    const api = createManagementApi('key')
    expect(await api.createAgent('agent')).toBe('a1')
    expect(await api.createPrompt('a1', 'prompt', 'one')).toEqual({ id: 'p1', draftId: 'd1' })
    await api.publish('p1', 'PromptLayer v1', { draftId: 'd1' })
    await api.publish('p1', 'PromptLayer v2', { content: 'two' })
    await api.saveDraft('p1', 'three')
    const base = 'https://api.raison.ist/v1/manage'
    expect(fetch.mock.calls.map(([url, init]) => [init.method, url, JSON.parse(String(init.body))])).toEqual([
      ['POST', `${base}/agents`, { name: 'agent' }],
      ['POST', `${base}/prompts`, { agentId: 'a1', name: 'prompt', content: 'one' }],
      ['POST', `${base}/prompts/p1/publish`, { draftId: 'd1', versionName: 'PromptLayer v1' }],
      ['POST', `${base}/prompts/p1/publish`, { content: 'two', versionName: 'PromptLayer v2' }],
      ['POST', `${base}/prompts/p1/drafts`, { content: 'three' }],
    ])
    for (const [, init] of fetch.mock.calls) expect(init.headers).toMatchObject({ Authorization: 'Bearer key' })
  })
  it('reads agents, drafts and the newest version name', async () => {
    const agents = [{ id: 'a1', name: 'agent', prompts: [] }]
    const drafts = [{ id: 'd1', content: 'text' }]
    const fetch = stubFetch(
      [{ agents }],
      [{ drafts }],
      [[{ name: 'PromptLayer v2' }, { name: 'PromptLayer v1' }]],
      [[]],
    )
    const api = createManagementApi('key')
    expect(await api.fetchAgents()).toEqual(agents)
    expect(await api.fetchDrafts('p1')).toEqual(drafts)
    expect(await api.fetchLatestName('p1')).toBe('PromptLayer v2')
    expect(await api.fetchLatestName('p2')).toBeUndefined()
    expect(fetch.mock.calls.map(([url, init]) => `${init.method} ${url.split('/manage')[1]}`)).toEqual([
      'GET /prompts',
      'GET /prompts/p1',
      'GET /prompts/p1/versions',
      'GET /prompts/p2/versions',
    ])
  })
  it('waits as long as Raison asks after a rate limit, then sends the request again', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const fetch = stubFetch([{}, { status: 429, headers: { 'Retry-After': '30' } }], [{ id: 'a1' }])
    expect(await createManagementApi('key').createAgent('agent')).toBe('a1')
    expect(wait).toHaveBeenCalledWith(31_000)
    expect(fetch.mock.calls[1]).toEqual([fetch.mock.calls[0][0], expect.objectContaining({ body: '{"name":"agent"}' })])
  })
  it('gives up after five rate limits', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const fetch = stubFetch(...Array.from({ length: 5 }, (): [unknown, ResponseInit] => [{}, { status: 429 }]))
    await expect(createManagementApi('key').createAgent('agent')).rejects.toThrow('limiting requests')
    expect(fetch).toHaveBeenCalledTimes(5)
  })
  it('uses HTTPS except on loopback', () => {
    expect(() => createManagementApi('key', 'https://api.raison.ist')).not.toThrow()
    expect(() => createManagementApi('key', 'http://localhost:5173')).not.toThrow()
    for (const url of ['http://api.raison.ist', 'api.raison.ist', 'localhost:5173'])
      expect(() => createManagementApi('key', url)).toThrow('RAISON_API_URL must start with https://')
  })
  it.each(['rsnm_SEC\nRET', 'rsnm_SEC RET', '“rsnm_SECRET”'])('refuses the key %j without showing it', (key) => {
    let message = ''
    try {
      createManagementApi(key)
    } catch (error) {
      message = String(error)
    }
    expect(message).toContain('Copy it again')
    expect(message).not.toMatch(/SEC|RET/)
  })
  it('explains a failed connection, a timeout and an answer that is not from Raison', async () => {
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }))
      .mockRejectedValueOnce(new DOMException('aborted', 'TimeoutError'))
      .mockResolvedValueOnce(new Response('<html>'))
    vi.stubGlobal('fetch', fetch)
    const api = createManagementApi('key')
    for (const message of [
      'Could not reach Raison at https://api.raison.ist (ENOTFOUND)',
      'did not answer within 60 seconds',
      'did not answer like the Raison API',
    ]) {
      const error = await api.createAgent('agent').catch((error) => error)
      expect(error.message).toContain(message)
      // The write may have been saved, so a rerun has to continue the import.
      expect(error).not.toBeInstanceOf(RequestRefused)
    }
    expect(fetch).toHaveBeenCalledTimes(3)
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
