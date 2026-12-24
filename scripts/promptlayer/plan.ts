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

function buildPrompts(source: Source, converter: Converter, notes: string[]) {
  const active = source.versions.filter((v) => !v.archived)
  const history = active.map((row, i) => {
    if (!Number.isSafeInteger(row.number) || row.number < 0) throw new TypeError('invalid version number')
    return { row, messages: readMessages(row.template, i === active.length - 1 ? notes : []) }
  })
  const latest = history.at(-1)
  const prompts: Prompt[] = []
  if (!latest) return prompts
  const buildPromptName = (role: string) => (role ? `${source.name} (${role})` : source.name)
  const dropped = new Map<string, Version>()
  for (const { row, messages } of history) {
    for (const role of messages.keys()) if (!latest.messages.has(role)) dropped.set(role, row)
  }
  for (const [role, row] of dropped) {
    notes.push(
      `${buildPromptName(role)} is not imported: the latest version does not have it. Version ${row.number}${formatLabels(row)} was the last with it`,
    )
  }

  for (const [role, blocks] of latest.messages) {
    if (!blocks.some((b) => b.text.trim())) continue
    const name = buildPromptName(role)
    const versions: Publication[] = []
    for (const entry of history) {
      const { row, messages } = entry
      const message = messages.get(role)
      if (!message) continue
      try {
        const content = converter.convert(message, entry === latest ? notes : [])
        if (!content.trim()) continue
        const previous = versions.at(-1)
        if (previous?.content === content) previous.labels.push(...row.labels)
        else versions.push({ number: row.number, content, labels: [...row.labels], message: row.message })
      } catch (error) {
        if (!(error instanceof NeedsManualFix)) throw error
        if (entry === latest) {
          notes.push(`${name} is saved as a draft with its original text: ${error.message}`)
          prompts.push({ name, versions: [], draft: blocks.map((b) => b.text).join('') })
          versions.length = 0
        } else notes.push(`version ${row.number}${formatLabels(row)} is not imported: ${error.message}`)
      }
    }
    if (versions.length) prompts.push({ name, versions })
  }
  return prompts
}

function validate(item: Item, source: Source, taken: Set<string>) {
  if (!source.name) return 'it has no name'
  if (!source.versions.some((v) => !v.archived)) return 'it has no active version'
  if (!item.prompts.length) return 'its latest version has no text'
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
