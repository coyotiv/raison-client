import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { strToU8, zipSync } from 'fflate'

test('the downloaded CommonJS file previews a ZIP without dependencies or credentials', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'promptlayer-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  copyFileSync(new URL('./dist/promptlayer.cjs', import.meta.url), join(cwd, 'promptlayer.cjs'))
  writeFileSync(join(cwd, 'package.json'), '{"type":"module"}')
  const rows = (row) => strToU8(JSON.stringify([row]))
  writeFileSync(
    join(cwd, 'export.zip'),
    zipSync({
      'prompts/prompt_registry.json': rows({ id: 1, prompt_name: 'Greeting' }),
      'prompts/prompt_versions.json': rows({
        prompt_id: 1,
        number: 1,
        prompt_template: { type: 'completion', template: 'Hello {name}' },
      }),
    }),
  )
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
  const live = run()
  assert.equal(live.status, 1)
  assert.match(live.stderr, /RAISON_MANAGEMENT_KEY/)
})
