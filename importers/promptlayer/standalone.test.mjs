import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { strToU8, zipSync } from 'fflate'

function prepareFolder(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'promptlayer-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  copyFileSync(new URL('./dist/promptlayer.cjs', import.meta.url), join(cwd, 'promptlayer.cjs'))
  writeFileSync(join(cwd, 'package.json'), '{"type":"module"}')
  const rows = (...list) => strToU8(JSON.stringify(list))
  writeFileSync(
    join(cwd, 'export.zip'),
    zipSync({
      'prompts/prompt_registry.json': rows({ id: 1, prompt_name: 'Greeting' }),
      'prompts/prompt_versions.json': rows(
        { prompt_id: 1, number: 1, prompt_template: { type: 'completion', template: 'Hello {name}' } },
        { prompt_id: 1, number: 2, prompt_template: { type: 'completion', template: 'Bye' }, archived: true },
      ),
    }),
  )
  return cwd
}

test('the downloaded CommonJS file previews a ZIP without dependencies or credentials', (t) => {
  const cwd = prepareFolder(t)
  const run = (...args) =>
    spawnSync(process.execPath, ['--no-global-search-paths', 'promptlayer.cjs', 'export.zip', ...args], {
      cwd,
      encoding: 'utf8',
      env: { RAISON_API_URL: 'invalid' },
      timeout: 5000,
    })
  const preview = run('--dry-run')
  assert.equal(preview.status, 0, preview.stderr)
  assert.match(preview.stdout, /Greeting: 1 version/)
  assert.match(preview.stdout, /Offline preview/)
  assert.match(run('--dry-run', '--include-archived').stdout, /Greeting: 2 version/)
  const live = run()
  assert.equal(live.status, 1)
  assert.match(live.stderr, /RAISON_MANAGEMENT_KEY/)
})

for (const [answer, code, writes] of [
  ['y', 0, ['/agents', '/prompts', '/prompts/p1/publish']],
  ['', 1, []],
  ['n', 1, []],
]) {
  test(`a live run writes ${writes.length} times when the user answers "${answer}"`, { timeout: 10_000 }, async (t) => {
    const cwd = prepareFolder(t)
    const posts = []
    const answers = {
      'GET /project': {
        name: 'Main',
        plan: { name: 'Free', agentCount: 0, agentLimit: 3, promptLimitPerAgent: 3 },
        environments: [{ name: 'Development' }],
        key: { scopes: ['prompts:write'] },
      },
      'GET /prompts': { agents: [] },
      'POST /agents': { id: 'a1' },
      'POST /prompts': { id: 'p1', draftId: 'd1' },
      'POST /prompts/p1/publish': {},
    }
    const server = createServer((request, response) => {
      const path = request.url.replace('/v1/manage', '')
      if (request.method === 'POST') posts.push(path)
      const body = answers[`${request.method} ${path}`]
      request.resume()
      response.writeHead(body ? 200 : 404).end(JSON.stringify(body ?? {}))
    })
    t.after(() => server.close())
    await once(server.listen(0, '127.0.0.1'), 'listening')
    const child = spawn(process.execPath, ['promptlayer.cjs', 'export.zip'], {
      cwd,
      env: { RAISON_API_URL: `http://127.0.0.1:${server.address().port}`, RAISON_MANAGEMENT_KEY: 'key' },
      stdio: ['pipe', 'ignore', 'pipe'],
    })
    t.after(() => child.kill())
    let errors = ''
    child.stderr.on('data', (data) => {
      const asked = errors.includes('[y/N]')
      errors += data
      if (!asked && errors.includes('[y/N]')) child.stdin.write(`${answer}\n`)
    })
    const [status] = await once(child, 'close')
    assert.equal(status, code, errors)
    assert.deepEqual(posts, writes)
  })
}
