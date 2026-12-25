import type { Source, Version } from './archive'
import { Converter, NeedsManualFix, readMessages } from './templates'

interface Publication {
  number: number
  content: string
  labels: string[]
  message: string
}

export interface Prompt {
  id?: string
  /** The draft in Raison that already holds the text of the first version. */
  draftId?: string
  name: string
  versions: Publication[]
  /** The original text of the last version, when it does not convert. */
  draft?: string
}

export interface Item {
  title: string
  agent: string
  prompts: Prompt[]
  notes: string[]
  problem?: string
  overLimit?: boolean
}

function formatLabels(version: Publication | Version) {
  return version.labels.length ? ` [${version.labels.join(', ')}]` : ''
}

export function buildVersionName(version: Publication) {
  const message = version.message ? `: ${version.message}` : ''
  return `PromptLayer v${version.number}${formatLabels(version)}${message}`.slice(0, 100).trim()
}

// 1. Read the messages of every version.
// 2. Make one prompt for each message that any version has.
// 3. Publish the versions that convert. Save the last text as a draft when it does not convert.
function buildPrompts(source: Source, converter: Converter, notes: string[]) {
  const history = source.versions.map((row, i) => {
    if (!Number.isSafeInteger(row.number) || row.number < 0) throw new TypeError('invalid version number')
    return { row, messages: readMessages(row.template, i === source.versions.length - 1 ? notes : []) }
  })
  const latest = history.at(-1)
  const prompts: Prompt[] = []
  const roles = new Set(history.flatMap((entry) => [...entry.messages.keys()]))

  for (const role of roles) {
    const name = role ? `${source.name} (${role})` : source.name
    const entries = history.filter((entry) => entry.messages.get(role)?.some((b) => b.text.trim()))
    const last = entries.at(-1)
    const versions: Publication[] = []
    let draft: string | undefined

    for (const entry of entries) {
      const { row, messages } = entry
      const blocks = messages.get(role) ?? []

      try {
        const content = converter.convert(blocks, entry === last ? notes : [])
        if (!content.trim()) continue
        const previous = versions.at(-1)
        if (previous?.content === content) previous.labels.push(...row.labels)
        else versions.push({ number: row.number, content, labels: [...row.labels], message: row.message })
      } catch (error) {
        if (!(error instanceof NeedsManualFix)) throw error

        if (entry === last) {
          notes.push(`${name} is saved as a draft with its original text: ${error.message}`)
          draft = blocks.map((b) => b.text).join('')
        } else notes.push(`version ${row.number}${formatLabels(row)} is not imported: ${error.message}`)
      }
    }

    if (!versions.length && !draft) continue
    if (last && last !== latest)
      notes.push(
        `the latest version does not have ${name}. Version ${last.row.number}${formatLabels(last.row)} was the last with it`,
      )
    prompts.push({ name, versions, draft })
  }

  return prompts
}

function validate(item: Item, source: Source, taken: Set<string>) {
  if (!source.name) return 'it has no name'
  if (!source.versions.length) return 'it has no version'
  if (!item.prompts.length) return 'it has no text'
  if (item.agent.length > 100 || item.prompts.some((p) => p.name.length > 100))
    return 'the folder or prompt name is longer than 100 characters'
  if (
    item.prompts.some((p) => (p.draft?.length ?? 0) > 1_000_000 || p.versions.some((v) => v.content.length > 1_000_000))
  )
    return 'a version is longer than 1,000,000 characters'
  const keys = new Set(item.prompts.map((p) => JSON.stringify([item.agent, p.name])))
  if (keys.size !== item.prompts.length || [...keys].some((key) => taken.has(key)))
    return 'another prompt in the export gets the same name'
  for (const key of keys) taken.add(key)
}

export function buildItems(sources: Source[]) {
  const converter = new Converter(sources)
  const taken = new Set<string>()
  const items: Item[] = []
  for (const source of sources) {
    if (source.snippet) continue
    const item: Item = {
      title: source.path || '(no name)',
      agent: source.folder || 'PromptLayer',
      prompts: [],
      notes: [],
    }
    try {
      item.prompts = buildPrompts(source, converter, item.notes)
      item.notes = [...new Set(item.notes)]
      item.problem = validate(item, source, taken)
    } catch (error) {
      if (!(error instanceof TypeError)) throw error
      item.problem = `its data has an unknown shape (${error.message})`
    }
    items.push(item)
  }
  for (const source of sources) {
    if (source.snippet && !converter.used.has(source))
      items.push({
        title: source.path,
        agent: source.folder,
        prompts: [],
        notes: [],
        problem: 'it is a snippet that no prompt uses',
      })
  }
  return items
}
