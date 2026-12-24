import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { parseArgs, stripVTControlCharacters } from 'node:util'
import { createManagementApi, DEFAULT_API_URL, parseApiUrl } from '../importers/api'
import type { Workspace } from '../importers/promptlayer/archive'
import { runImport } from '../importers/promptlayer/import'

const YES = /^(y|yes)$/i
const interactive = process.stdin.isTTY && process.stderr.isTTY

async function ask(message: string, secret = false) {
  // Keep readline's terminal editing and raw mode, but discard all echo for the key.
  const output = secret ? new Writable({ write: (_, __, done) => done() }) : process.stderr
  const input = createInterface({ input: process.stdin, output, terminal: !!interactive })
  const controller = new AbortController()
  input.on('SIGINT', () => controller.abort())
  input.on('close', () => controller.abort())
  try {
    // Enable raw mode before showing the prompt so an immediate paste cannot echo.
    process.stderr.write(message)
    return (await input.question('', { signal: controller.signal })).trim()
  } finally {
    input.close()
    if (secret) process.stderr.write('\n')
  }
}

async function chooseWorkspace(choices: Workspace[]) {
  console.log('Choose a PromptLayer workspace:')
  for (const [index, choice] of choices.entries())
    console.log(stripVTControlCharacters(`  ${index + 1}. ${choice.name} (ID ${choice.id})`))
  while (true) {
    const number = Number(await ask(`Workspace number (1–${choices.length}): `))
    if (Number.isInteger(number) && choices[number - 1]) return choices[number - 1].id
  }
}

async function connect() {
  const url = process.env.RAISON_API_URL || DEFAULT_API_URL
  let key = process.env.RAISON_MANAGEMENT_KEY?.trim()
  if (!key && interactive) {
    console.log(
      `Connecting to ${parseApiUrl(url).origin}. Create a read and write management key under API Keys in your Raison project.`,
    )
    key = await ask('Management key (input hidden): ', true)
  }
  if (!key) throw new Error('Set RAISON_MANAGEMENT_KEY or run in a terminal to enter a management key.')
  return createManagementApi(key, url)
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'dry-run': { type: 'boolean' },
      workspace: { type: 'string' },
      'include-archived': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help || positionals.length !== 1) {
    console.log('Usage: node promptlayer.cjs export.zip [--dry-run] [--workspace ID_OR_NAME] [--include-archived]')
    console.log('Use --dry-run for an offline preview. Omit it to check your project and confirm before importing.')
    console.log('Use --include-archived to also import archived versions that are newer than the last active one.')
    return values.help ? 0 : 1
  }
  return runImport(connect, {
    readZip: () => readFile(positionals[0]),
    workspace: values.workspace,
    chooseWorkspace: interactive ? chooseWorkspace : undefined,
    dryRun: values['dry-run'],
    includeArchived: values['include-archived'],
    confirm: async () => YES.test(await ask('\nImport these prompts now? [y/N] ')),
    log: (message) => console.log(stripVTControlCharacters(message)),
  })
}

main()
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    console.error(error.name === 'AbortError' ? 'Cancelled.' : stripVTControlCharacters(`Error: ${error.message}`))
    process.exitCode = 1
  })
