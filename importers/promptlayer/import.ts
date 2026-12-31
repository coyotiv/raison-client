import { type Agent, type ManagementApi, type Plan, RequestRefused, UNLIMITED } from '../api'
import { readArchive, type Workspace } from './archive'
import { buildItems, buildVersionName, type Item, type Prompt } from './plan'

const WRITE_SCOPE = 'prompts:write'
// Node cannot read a file of 2 GiB or more into memory.
const FILE_TOO_LARGE = 'ERR_FS_FILE_TOO_LARGE'
// The version names that `buildVersionName` writes.
const IMPORTED_VERSION = /^PromptLayer v(\d+)\b/

interface Options {
  readZip: () => Promise<Uint8Array>
  workspace?: string
  chooseWorkspace?: (choices: Workspace[]) => Promise<string>
  dryRun?: boolean
  /** Also import the archived versions that are newer than the last active one. */
  includeArchived?: boolean
  confirm: () => Promise<boolean>
  log?: (message: string) => void
}

// For each prompt that Raison already has:
// 1. Skip a prompt that is only a draft. It is written once, then the user fixes and publishes it.
// 2. Continue from the draft of a run that stopped before the first publish.
// 3. Skip a prompt whose fixed draft the user published.
// 4. Keep only the versions that are newer than the last imported one.
// 5. Drop the draft when the prompt already has one.
// A prompt that the import did not create stops the whole item.
async function matchExisting(api: ManagementApi, item: Item, agent: Agent) {
  for (const prompt of item.prompts) {
    const found = agent.prompts.find((p) => p.name === prompt.name)
    if (!found) continue
    prompt.id = found.id

    if (!found.latestVersion) {
      if (!prompt.versions.length) {
        prompt.draft = undefined
        continue
      }

      const drafts = await api.fetchDrafts(found.id)
      prompt.draftId = drafts.find((draft) => draft.content === prompt.versions[0].content)?.id
      if (prompt.draftId) continue
      item.problem = `"${prompt.name}" exists in Raison without a version. Check its draft before retrying`
      return
    }

    const imported = IMPORTED_VERSION.exec((await api.fetchLatestName(found.id)) ?? '')

    if (!imported && prompt.draft) {
      prompt.versions = []
      prompt.draft = undefined
      continue
    }

    if (!imported) {
      item.problem = `"${prompt.name}" already exists in Raison. It was not changed`
      return
    }

    prompt.versions = prompt.versions.filter((v) => v.number > Number(imported[1]))
    if (prompt.draft && (await api.fetchDrafts(found.id)).length) prompt.draft = undefined
  }
}

function isWithinLimit(total: number, limit: number) {
  return limit === UNLIMITED || total <= limit
}

// 1. Count the agents and prompts that Raison already has.
// 2. Add each item that fits. Mark the others as over the limit.
function applyLimits(items: Item[], plan: Plan, agents: Agent[]) {
  const counts = new Map(agents.map((agent) => [agent.name, agent.prompts.length]))
  let agentCount = plan.agentCount
  for (const item of items) {
    const added = item.prompts.filter((p) => !p.id).length
    if (item.problem || !added) continue
    const newAgent = !counts.has(item.agent)
    const total = (counts.get(item.agent) ?? 0) + added
    // Reserve every message of this prompt together or skip it entirely.
    const agentFits = !newAgent || isWithinLimit(agentCount + 1, plan.agentLimit)
    if (!agentFits || !isWithinLimit(total, plan.promptLimitPerAgent)) {
      item.overLimit = true
      continue
    }
    counts.set(item.agent, total)
    if (newAgent) agentCount++
  }
}

// 1. List the prompts to import by agent, with their notes.
// 2. List what is not imported and why.
// 3. Show the totals and the environment that gets the versions.
function preview(items: Item[], environment: string | undefined, log: (text: string) => void) {
  const ready = items.filter((item) => !item.problem && !item.overLimit && item.prompts.length)
  for (const agent of new Set(ready.map((item) => item.agent))) {
    log(`\nAgent: ${agent}`)
    for (const item of ready.filter((item) => item.agent === agent)) {
      for (const prompt of item.prompts) {
        const versions = prompt.versions.length ? `${prompt.versions.length} version(s)` : ''
        const draft = prompt.draft ? 'draft' : ''
        log(`  ${prompt.name}: ${[versions, draft].filter(Boolean).join(' and ')}`)
      }
      for (const note of item.notes) log(`    note: ${note}`)
    }
  }
  const problems = items.filter((item) => item.problem)
  if (problems.length) log('\nNot imported:')
  for (const item of problems) log(`  ${item.title}: ${item.problem}`)
  const skipped = items.filter((item) => item.overLimit)
  if (skipped.length) {
    log(`\nWARNING: your plan has no room for ${skipped.length} PromptLayer prompt(s):`)
    for (const item of skipped) log(`  ${item.title}`)
    log('Upgrade your plan and run this again to import them.')
  }
  const prompts = ready.flatMap((item) => item.prompts)
  const versions = prompts.reduce((sum, p) => sum + p.versions.length, 0)
  const drafts = prompts.filter((prompt) => prompt.draft).length
  log(`\n${prompts.length} prompt(s), ${versions} version(s), ${drafts} draft(s).`)
  if (environment && versions) log(`Every imported version will be deployed to ${environment} in order, oldest first.`)
  log('Model settings, tools, output schemas, datasets and request logs are not imported.')
  return ready
}

// 1. Create the prompt when Raison does not have it.
// 2. Publish its versions, oldest first.
// 3. Save the draft last, so it stays on top of the versions.
async function writePrompt(api: ManagementApi, agentId: string, prompt: Prompt) {
  let id = prompt.id
  let draftId = prompt.draftId

  if (!id) {
    const created = await api.createPrompt(agentId, prompt.name, prompt.versions[0]?.content ?? prompt.draft ?? '')
    // A new prompt with no version already holds the draft.
    if (!prompt.versions.length) return
    id = created.id
    draftId = created.draftId
  }

  for (const [index, version] of prompt.versions.entries()) {
    // The draft already holds the text of the first version.
    const input = index === 0 && draftId ? { draftId } : { content: version.content }
    await api.publish(id, buildVersionName(version), input)
  }

  if (prompt.draft) await api.saveDraft(id, prompt.draft)
}

function isCount(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isLimit(value: unknown) {
  return value === UNLIMITED || isCount(value)
}

function formatLimit(limit: number) {
  return limit === UNLIMITED ? 'unlimited' : limit
}

async function readItems(options: Options) {
  const zip = await options.readZip().catch((error) => {
    if (error?.code !== FILE_TOO_LARGE) throw error

    throw new Error(
      'The ZIP is too large to read. Make a new ZIP with only its prompts, snippets and identity folders, then run this again.',
    )
  })
  const archive = readArchive(zip)
  const workspace =
    options.workspace ??
    (archive.workspaces.length > 1 ? await options.chooseWorkspace?.(archive.workspaces) : undefined)
  return buildItems(archive.readSources(workspace), options.includeArchived)
}

// 1. Read the ZIP. A dry run shows the preview and stops here.
// 2. Check the project, its plan limits and its environments.
// 3. Compare the prompts with the ones in Raison and show the preview.
// 4. Check the key and ask the user to confirm.
// 5. Write the agents and prompts.
export async function runImport(connect: () => Promise<ManagementApi>, options: Options) {
  const log = options.log ?? console.log
  const items = await readItems(options)
  if (options.dryRun) {
    preview(items, undefined, log)
    log(
      'Offline preview only. Run without --dry-run to check existing prompts, plan limits and the target environment before confirming.',
    )
    return 0
  }

  const api = await connect()
  const { name, plan, environments, key } = await api.fetchProject()
  if (!plan || !isCount(plan.agentCount) || !isLimit(plan.agentLimit) || !isLimit(plan.promptLimitPerAgent)) {
    throw new Error('This Raison server does not report plan limits. Update it first.')
  }
  if (!environments.length) throw new Error('This Raison project has no environments. Add one first.')
  log(`Project: ${name}`)
  log(
    `Plan: ${plan.name} (agents: ${plan.agentCount} used, ${formatLimit(plan.agentLimit)} allowed; prompts per agent: ${formatLimit(plan.promptLimitPerAgent)} allowed)`,
  )

  const agents = await api.fetchAgents()
  const byName = new Map(agents.map((a) => [a.name, a]))
  for (const item of items) {
    const agent = byName.get(item.agent)
    if (agent && !item.problem) await matchExisting(api, item, agent)
    item.prompts = item.prompts.filter((p) => p.versions.length || p.draft)
  }
  applyLimits(items, plan, agents)
  const ready = preview(items, environments[0].name, log)
  if (!ready.length) {
    log('Nothing to import.')
    return 0
  }
  if (!key.scopes.includes(WRITE_SCOPE))
    throw new Error('This key is read-only. Create a management key with "Read and write" access, then run this again.')
  if (!(await options.confirm())) {
    log('Stopped. Nothing was written.')
    return 1
  }
  const ids = new Map(agents.map((a) => [a.name, a.id]))
  try {
    for (const item of ready) {
      const id = ids.get(item.agent) ?? (await api.createAgent(item.agent))
      ids.set(item.agent, id)
      for (const prompt of item.prompts) {
        log(`  ${item.agent} / ${prompt.name}`)
        await writePrompt(api, id, prompt)
      }
    }
  } catch (error) {
    const hint =
      error instanceof RequestRefused
        ? 'Fix this problem, then run the same command again.'
        : 'Run the same command again to continue.'

    throw new Error(`${error instanceof Error ? error.message : error}\nThe import is not complete. ${hint}`)
  }
  log('Import complete. Review the imported versions and drafts in Raison.')
  return 0
}
