import { setTimeout as wait } from 'node:timers/promises'

/** The value of a plan limit that has no maximum. */
export const UNLIMITED = -1

export interface Plan {
  name: string
  agentCount: number
  agentLimit: number
  promptLimitPerAgent: number
}

export interface Agent {
  id: string
  name: string
  prompts: { id: string; name: string; latestVersion: number | null }[]
}

/** Raison refused the request, so the same request fails again. */
export class RequestRefused extends Error {}

export interface ManagementApi {
  fetchProject(): Promise<{ name: string; plan?: Plan; environments: { name: string }[]; key: { scopes: string[] } }>
  fetchAgents(): Promise<Agent[]>
  fetchLatestName(id: string): Promise<string | undefined>
  fetchDrafts(id: string): Promise<{ id: string; content: string }[]>
  createAgent(name: string): Promise<string>
  createPrompt(agentId: string, name: string, content: string): Promise<{ id: string; draftId: string }>
  publish(id: string, versionName: string, input: { draftId: string } | { content: string }): Promise<void>
  saveDraft(id: string, content: string): Promise<void>
}

export const DEFAULT_API_URL = 'https://api.raison.ist'
const TRAILING_SLASHES = /\/+$/
const WHOLE_SECONDS = /^\d+$/
// Printable ASCII without spaces, which is all that a key can hold.
const KEY = /^[\x21-\x7e]+$/
const TIMEOUT_SECONDS = 60

/** Only this computer can be reached without HTTPS, because each request holds the key. */
export function parseApiUrl(baseUrl: string) {
  const url = URL.canParse(baseUrl) ? new URL(baseUrl) : undefined
  const local = url?.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (!url || (url.protocol !== 'https:' && !local)) throw new Error('RAISON_API_URL must start with https://')
  return url
}

export function createManagementApi(key: string, baseUrl = DEFAULT_API_URL): ManagementApi {
  const { origin } = parseApiUrl(baseUrl)
  // Without this check, the error of `fetch` shows the key.
  if (!KEY.test(key))
    throw new Error('The management key has a space, a line break or an unusual character in it. Copy it again.')
  const base = `${baseUrl.replace(TRAILING_SLASHES, '')}/v1/manage`

  // `fetch` says only "fetch failed", and keeps the reason in the cause.
  function explainFailure(error: unknown) {
    if (!(error instanceof Error)) return error

    if (error.name === 'TimeoutError')
      return new Error(`Raison did not answer within ${TIMEOUT_SECONDS} seconds (${origin}).`)

    if (error instanceof SyntaxError)
      return new Error(`${origin} did not answer like the Raison API. Check RAISON_API_URL.`)

    const { cause } = error as { cause?: { code?: string } }

    return new Error(`Could not reach Raison at ${origin} (${cause?.code ?? error.message}). Check your connection.`)
  }

  // 1. Send the request and return the answer when it succeeds.
  // 2. Stop on every error except a rate limit.
  // 3. On a rate limit, wait as long as Raison asks and send it again, up to five times in total.
  async function request<T>(path: string, body?: Record<string, string>): Promise<T> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const response = await fetch(base + path, {
        method: body ? 'POST' : 'GET',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
          'User-Agent': 'raison-importer',
        },
        body: body && JSON.stringify(body),
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_SECONDS * 1000),
      }).catch((error) => {
        throw explainFailure(error)
      })
      if (response.ok)
        return response.json().catch((error) => {
          throw explainFailure(error)
        })
      // Only 429 is known to leave the server unchanged. Never replay an ambiguous write.
      if (response.status !== 429) {
        const data = await response.json().catch(() => null)
        const message = data?.error?.message ?? data?.message ?? response.statusText
        const text = `Raison answered ${response.status}: ${message}`
        // A redirect or a 4xx answer is the same on the next try. A 5xx answer can change.
        if (response.status < 500) throw new RequestRefused(text)

        throw new Error(text)
      }
      await response.body?.cancel()
      if (attempt === 4) break
      const retry = response.headers.get('Retry-After') ?? ''
      const seconds = WHOLE_SECONDS.test(retry) ? Math.min(Number(retry), 60) : 60
      console.log(`  Rate limit reached. Waiting ${seconds} seconds.`)
      await wait((seconds + 1) * 1000)
    }
    throw new Error('Raison is limiting requests. Wait a few minutes.')
  }

  return {
    fetchProject: () => request('/project'),
    fetchAgents: async () => (await request<{ agents: Agent[] }>('/prompts')).agents,
    fetchLatestName: async (id) => (await request<{ name?: string }[]>(`/prompts/${id}/versions`))[0]?.name,
    fetchDrafts: async (id) => (await request<{ drafts: { id: string; content: string }[] }>(`/prompts/${id}`)).drafts,
    createAgent: async (name) => (await request<{ id: string }>('/agents', { name })).id,
    createPrompt: (agentId, name, content) => request('/prompts', { agentId, name, content }),
    publish: async (id, versionName, input) => {
      await request(`/prompts/${id}/publish`, { ...input, versionName })
    },
    saveDraft: async (id, content) => {
      await request(`/prompts/${id}/drafts`, { content })
    },
  }
}
