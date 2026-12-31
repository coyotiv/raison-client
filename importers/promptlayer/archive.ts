import { unzipSync } from 'fflate'

const tables = {
  registry: 'prompts/prompt_registry.json',
  versions: 'prompts/prompt_versions.json',
  labels: 'prompts/prompt_labels.json',
  folders: 'prompts/folders.json',
  snippets: 'snippets/snippets.json',
  workspaces: 'identity/workspaces.json',
}

const PATH_SEPARATOR = /[\\/]/
const WHITESPACE = /\s+/g

export type Row = Record<string, unknown>
export function isRow(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export interface Version {
  number: number
  labels: string[]
  message: string
  template: unknown
  metadata?: unknown
  archived: boolean
}

export interface Source {
  name: string
  folder: string
  path: string
  snippet: boolean
  versions: Version[]
}

function isTable(name: string, path: string) {
  return name === path || name.endsWith(`/${path}`)
}

// 1. Unzip only the tables that the import needs.
// 2. Find the folder of the export from the path of its prompt registry.
// 3. Return a function that reads one table. A missing table has no rows.
function openExport(bytes: Uint8Array) {
  // An account export also contains logs and datasets. Never inflate those entries.
  const paths = Object.values(tables)
  const files = unzipSync(bytes, { filter: ({ name }) => paths.some((path) => isTable(name, path)) })
  const roots = Object.keys(files)
    .filter((name) => isTable(name, tables.registry))
    .map((name) => name.slice(0, -tables.registry.length))
  if (roots.length !== 1) throw new Error(`Expected one ${tables.registry} in the PromptLayer ZIP.`)
  return (table: keyof typeof tables): Row[] => {
    const name = tables[table]
    const file = files[roots[0] + name]
    if (!file) return []
    let data: unknown
    try {
      data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(file))
    } catch {
      throw new Error(`${name} in the ZIP is not valid JSON.`)
    }
    if (!Array.isArray(data) || !data.every(isRow)) throw new Error(`${name} in the ZIP is not a list of records.`)
    return data
  }
}

export interface Workspace {
  id: string
  name: string
}

function readSnippetName(row: Row) {
  return String(row.prompt_name || row.name || '')
}

// Without a prompt ID, a snippet's own ID can match an unrelated prompt, so the names must match too.
function isSamePrompt(snippet: Row, promptName: unknown) {
  return snippet.prompt_id != null || String(promptName ?? '').trim() === readSnippetName(snippet)
}

// 1. Read the prompts and snippets, without the deleted ones.
// 2. Collect the workspaces. Stop when a row could belong to more than one.
// 3. Return the workspaces and a function that reads the prompts of one of them.
export function readArchive(bytes: Uint8Array) {
  const read = openExport(bytes)
  const prompts = read('registry')
  const registry = prompts.filter((row) => !row.deleted)
  const deleted = new Map(prompts.filter((row) => row.deleted).map((row) => [String(row.id), row]))
  // The snippet table can still list a snippet whose prompt is deleted in the registry.
  const snippets = read('snippets').filter((row) => {
    const prompt = deleted.get(String(row.prompt_id ?? row.id))
    return !row.deleted && !(prompt && isSamePrompt(row, prompt.prompt_name))
  })
  const workspaces = read('workspaces')
  const names = new Map(workspaces.map((row) => [String(row.id), String(row.name ?? '')]))
  // Versions and labels are joined by IDs. Top-level rows must have an unambiguous owner.
  const ids = new Set(names.keys())
  const parents = [...registry, ...snippets]
  for (const row of parents) {
    if (row.workspace_id != null) ids.add(String(row.workspace_id))
  }
  if (ids.size > 1 && parents.some((row) => row.workspace_id == null)) {
    throw new Error(
      'A prompt or snippet has no workspace ID in this multi-workspace ZIP. Use a single-workspace export.',
    )
  }
  const choices = [...ids].sort().map((id) => ({ id, name: names.get(id) || 'no name' }))
  return {
    workspaces: choices,
    readSources(selection?: string) {
      const workspace = selectWorkspace(choices, selection)
      return readSources(read, registry, snippets, workspace)
    },
  }
}

function selectWorkspace(choices: Workspace[], selection?: string) {
  if (selection === undefined && choices.length <= 1) return choices[0]?.id
  if (choices.some(({ id }) => id === selection)) return selection
  const matches = choices.filter(({ name }) => name === selection)
  if (matches.length === 1) return matches[0].id
  const list = choices.map(({ id, name }) => `${id} (${name})`)
  throw new Error(`Choose one workspace with --workspace ID. This export has: ${list.join(', ') || 'none'}`)
}

// 1. Read the folder paths and the prompts of the workspace.
// 2. Add the versions, with their labels, to their prompts.
// 3. Mark the prompts that are snippets. Add the snippets that have only a text.
// 4. Sort the versions of each prompt, oldest first.
function readSources(
  read: ReturnType<typeof openExport>,
  registry: Row[],
  snippets: Row[],
  workspace?: string,
): Source[] {
  const isSelected = (row: Row) => row.workspace_id == null || String(row.workspace_id) === workspace
  const folders = new Map(
    read('folders')
      .filter(isSelected)
      .map((row) => [
        String(row.id),
        String(row.location ?? '')
          .split(PATH_SEPARATOR)
          .map((s) => s.trim())
          .filter(Boolean)
          .join('/'),
      ]),
  )

  function buildSource(row: Row, name: string, snippet: boolean): Source {
    const folder = folders.get(String(row.folder_id)) ?? ''
    return { name, folder, path: folder ? `${folder}/${name}` : name, snippet, versions: [] }
  }

  const prompts = new Map<string, Source>()
  for (const row of registry.filter(isSelected)) {
    prompts.set(String(row.id), buildSource(row, String(row.prompt_name ?? '').trim(), !!row.is_snippet))
  }
  const labels = new Map<string, string[]>()
  for (const row of read('labels').filter(isSelected)) {
    if (!row.name) continue
    const id = String(row.prompt_version_id)
    labels.set(id, [...(labels.get(id) ?? []), String(row.name)])
  }
  const versions = read('versions')
  if (prompts.size && !versions.length) throw new Error(`The ZIP has prompts but no versions (${tables.versions}).`)
  for (const row of versions.filter(isSelected)) {
    prompts.get(String(row.prompt_id))?.versions.push({
      number: Number(row.number),
      labels: labels.get(String(row.id)) ?? [],
      message: String(row.commit_message ?? '')
        .trim()
        .replace(WHITESPACE, ' '),
      template: row.prompt_template,
      metadata: row.metadata,
      archived: !!row.archived,
    })
  }
  for (const row of snippets.filter(isSelected)) {
    const name = readSnippetName(row)
    const registered = prompts.get(String(row.prompt_id ?? row.id))
    if (registered && isSamePrompt(row, registered.name)) {
      registered.snippet = true
    } else if (name && typeof row.content === 'string') {
      const snippet = buildSource(row, name, true)
      snippet.versions.push({
        number: 1,
        message: '',
        labels: [],
        archived: false,
        template: { ...row, type: 'completion', template: row.content },
      })
      prompts.set(`snippet:${row.id ?? name}`, snippet)
    }
  }
  for (const prompt of prompts.values()) prompt.versions.sort((a, b) => a.number - b.number)
  return [...prompts.values()]
}
