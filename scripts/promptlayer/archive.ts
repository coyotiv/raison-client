import { unzipSync } from 'fflate'

const tables = {
  registry: 'prompts/prompt_registry.json',
  versions: 'prompts/prompt_versions.json',
  labels: 'prompts/prompt_labels.json',
  folders: 'prompts/folders.json',
  snippets: 'snippets/snippets.json',
  workspaces: 'identity/workspaces.json',
}

export type Row = Record<string, unknown>
export function isRow(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export interface Version {
  number: number
  labels: string[]
  message: string
  template: unknown
  archived: boolean
}

export interface Source {
  name: string
  folder: string
  path: string
  snippet: boolean
  versions: Version[]
}

function openExport(bytes: Uint8Array) {
  // An account export also contains logs and datasets. Never inflate those entries.
  const paths = Object.values(tables)
  const roots: string[] = []
  const files = unzipSync(bytes, {
    filter: ({ name }) => {
      const path = paths.find((path) => name === path || name.endsWith(`/${path}`))
      if (path === tables.registry) roots.push(name.slice(0, -path.length))
      return !!path
    },
  })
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

export function readArchive(bytes: Uint8Array) {
  const read = openExport(bytes)
  const registry = read('registry').filter((row) => !row.deleted)
  const snippets = read('snippets')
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
          .split(/[\\/]/)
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
        .replace(/\s+/g, ' '),
      template: row.prompt_template,
      archived: !!row.archived,
    })
  }
  for (const row of snippets.filter(isSelected)) {
    const name = String(row.prompt_name || row.name || '')
    const registered = prompts.get(String(row.prompt_id ?? row.id))
    if (registered && (row.prompt_id != null || registered.name === name)) {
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
