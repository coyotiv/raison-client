import { isRow, type Row, type Source, type Version } from './archive'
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

// The first half of an emoji whose second half was cut off.
const HALF_EMOJI = /[\uD800-\uDBFF]$/

export function buildVersionName(version: Publication) {
  const message = version.message ? `: ${version.message}` : ''
  return `PromptLayer v${version.number}${formatLabels(version)}${message}`.slice(0, 100).replace(HALF_EMOJI, '').trim()
}

// `a`, `a and b` or `a, b and c`.
function formatList(items: string[]) {
  const last = items.slice(-1)
  const others = items.slice(0, -1).join(', ')
  return others ? `${others} and ${last}` : last.join('')
}

// 1. Collect the model name and the names of its settings. A value can hold an API key, so it is never shown.
// 2. Count the tools. Older templates keep them in `functions`.
// 3. Look for an output schema, which PromptLayer keeps in the `response_format` setting.
function describeSkippedSettings({ template, metadata }: Version) {
  const model: Row = isRow(metadata) && isRow(metadata.model) ? metadata.model : {}
  const parameters: Row = isRow(model.parameters) ? model.parameters : {}
  const format = parameters.response_format
  const hasSchema = isRow(format) && format.type === 'json_schema'
  const names = Object.keys(parameters).filter(
    (name) => parameters[name] != null && !(hasSchema && name === 'response_format'),
  )
  const settings = [model.name, ...names].filter(Boolean)
  const toolLists = isRow(template) ? [template.tools, template.functions] : []
  const toolCount = toolLists.filter(Array.isArray).find((list) => list.length)?.length ?? 0
  const skipped: string[] = []

  if (settings.length) skipped.push(`model settings (${settings.join(', ')})`)

  if (toolCount) skipped.push(toolCount === 1 ? '1 tool' : `${toolCount} tools`)

  if (hasSchema) skipped.push('an output schema')

  return formatList(skipped)
}

// Raison deploys the version that is published last, so an archived version must not come after the last active one.
// A prompt with only archived versions keeps them all. So does an import with `--include-archived`.
function skipNewerArchived(versions: Version[], notes: string[], includeArchived: boolean) {
  const end = versions.map((version) => version.archived).lastIndexOf(false) + 1
  const newer = versions.slice(end)
  const newest = newer.at(-1)
  if (!end || !newest) return versions

  if (includeArchived) {
    notes.push(`version ${newest.number}${formatLabels(newest)} is archived, but is imported as the latest version`)
    return versions
  }

  for (const version of newer)
    notes.push(
      `version ${version.number}${formatLabels(version)} is not imported: it is archived and newer than the last active version. Use --include-archived to import it`,
    )

  return versions.slice(0, end)
}

// 1. Read the messages of every version. Skip an older version that has an unknown shape.
// 2. A latest version with an unknown shape stops the whole prompt.
function readHistory(versions: Version[], notes: string[]) {
  const latest = versions.at(-1)
  const history: { row: Version; messages: ReturnType<typeof readMessages> }[] = []

  for (const row of versions) {
    try {
      history.push({ row, messages: readMessages(row.template, row === latest ? notes : []) })
    } catch (error) {
      if (!(error instanceof TypeError) || row === latest) throw error

      notes.push(
        `version ${row.number}${formatLabels(row)} is not imported: its data has an unknown shape (${error.message})`,
      )
    }
  }

  return history
}

// 1. Read the messages of the versions to import.
// 2. Make one prompt for each message that any version has.
// 3. Publish the versions that convert. Save the last text as a draft when it does not convert.
function buildPrompts(source: Source, converter: Converter, notes: string[], includeArchived: boolean) {
  if (source.versions.some(({ number }) => !Number.isSafeInteger(number) || number < 0))
    throw new TypeError('invalid version number')

  const history = readHistory(skipNewerArchived(source.versions, notes, includeArchived), notes)
  const latest = history.at(-1)
  const skipped = latest && describeSkippedSettings(latest.row)

  if (skipped) notes.push(`the import leaves out ${skipped}. Add them as attributes in Raison, or set them in your app`)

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

// 1. Check that the prompt has a name, a version and text.
// 2. Check the length of its names and texts.
// 3. Check that no other prompt has the same name in the same agent.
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

// 1. Build one item for each prompt, with its notes and its problem.
// 2. Report the snippets that no prompt used.
export function buildItems(sources: Source[], includeArchived = false) {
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
      item.prompts = buildPrompts(source, converter, item.notes, includeArchived)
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
