import type { KeptAnswer, OfflineStore } from './store'

/**
 * The API client's transport with a memory (adea#432). Every read goes to the server first; only
 * when the network fails is the last answer to the same read shown instead, and whoever asked is
 * told how old it is. A refusal from the server is always the server's: nothing kept replaces it.
 * Writes are never answered from here.
 */

/** With an answer to fall back on, a read on a dead connection does not wait for its timeout. */
const SLOW_MS = 8_000
/** A server that says nothing for this many times as long counts as gone. */
const DEAD_FACTOR = 4

const WORKSPACE = String.raw`^\/api\/v1\/workspaces\/[^/]+\/`
/**
 * The reads kept: what Octy's pages list, conversations, and the public key material that opens
 * their sealed messages here. Never kept: presence and anything else about now, approvals, model
 * connections and other settings, search, and files.
 */
const KEPT_READS: readonly RegExp[] = [
  /^\/api\/workspaces$/,
  ...[
    String.raw`(?:agents|artifacts|channels|members|projects|read-state|runtime-nodes|tasks)$`,
    String.raw`tasks\/[^/]+$`,
    String.raw`channels\/[^/]+\/(?:messages|participants|lead-turns)$`,
    String.raw`relay\/(?:keyring|octy-host|content-keys\/[^/]+)$`,
  ].map((rest) => new RegExp(WORKSPACE + rest)),
]

const shown = (answer: KeptAnswer) =>
  new Response(answer.body, { headers: { 'content-type': 'application/json' } })

/** The name a read is kept under; nothing for a request that is never kept. */
export function keptReadPath(url: string, method = 'GET'): string | undefined {
  if (method.toUpperCase() !== 'GET') return undefined
  const { pathname, searchParams, search } = new URL(url, 'https://octy.invalid')
  // Asking what is new since a moment has no use later, and each asks under another name.
  if (searchParams.has('afterSequence') || searchParams.has('approvers')) return undefined
  return KEPT_READS.some((read) => read.test(pathname)) ? pathname + search : undefined
}

const isAbort = (error: unknown) => (error as { name?: unknown } | null)?.name === 'AbortError'

const workspaceOf = (path: string) => /^\/api\/v1\/workspaces\/([^/?]+)/.exec(path)?.[1]

/** The workspaces a fresh list names; what is kept of any other goes. */
function listedWorkspaces(body: string): ReadonlySet<string> | undefined {
  try {
    const list: unknown = JSON.parse(body)
    return Array.isArray(list)
      ? new Set(list.map((entry: { id?: unknown }) => encodeURIComponent(String(entry.id))))
      : undefined
  } catch {
    return undefined
  }
}

type Options = Readonly<{
  fetch: (url: string, init: RequestInit) => Promise<Response>
  store: Pick<OfflineStore, 'readAnswer' | 'saveAnswer' | 'dropAnswers' | 'lock'>
  /** The server answered, whatever it said. */
  onOnline: () => void
  /** The network failed; `savedAt` says how old the answer shown instead is. */
  onOffline: (savedAt?: number) => void
  /** A read that was answered from here because it was slow has a newer answer now. */
  onNewer: () => void
  slowMs?: number
}>

const quietly = (work: Promise<void>) => void work.catch(() => undefined)

export function createOfflineFetch(options: Options) {
  async function settle(path: string | undefined, response: Response): Promise<void> {
    options.onOnline()
    if (response.status === 401) return quietly(options.store.lock())
    if (!path) return
    if (response.status === 403 || response.status === 404 || response.status === 410)
      return quietly(options.store.dropAnswers((kept) => kept === path))
    if (response.status !== 200 || !response.headers.get('content-type')?.includes('json')) return
    const body = await response.clone().text()
    quietly(options.store.saveAnswer(path, body))
    if (path !== '/api/workspaces') return
    const listed = listedWorkspaces(body)
    if (listed)
      quietly(
        options.store.dropAnswers((kept) => {
          const workspace = workspaceOf(kept)
          return workspace !== undefined && !listed.has(workspace)
        })
      )
  }

  return async (url: string, init: RequestInit = {}): Promise<Response> => {
    const path = keptReadPath(url, init.method)
    const network = options.fetch(url, init).then((response) => {
      settle(path, response).catch(() => undefined)
      return response
    })
    const keptAnswer = async () =>
      path ? options.store.readAnswer(path).catch(() => undefined) : undefined
    /** Slow is not offline: what is kept is shown, and read again only if it turns out old. */
    const meanwhile = async () => {
      const answer = await keptAnswer()
      if (!answer) return undefined
      const dead = setTimeout(
        () => options.onOffline(answer.savedAt),
        (options.slowMs ?? SLOW_MS) * (DEAD_FACTOR - 1)
      )
      network.finally(() => clearTimeout(dead)).catch(() => undefined)
      network.then(
        async (late) => {
          if (late.ok && (await late.clone().text()) !== answer.body) options.onNewer()
        },
        (error: unknown) => {
          if (!isAbort(error)) options.onOffline(answer.savedAt)
        }
      )
      return shown(answer)
    }
    let timer: ReturnType<typeof globalThis.setTimeout> | number | undefined
    const slow = new Promise<undefined>((resolve) => {
      if (path) timer = setTimeout(resolve, options.slowMs ?? SLOW_MS)
    })
    try {
      return (await Promise.race([network, slow])) ?? (await meanwhile()) ?? (await network)
    } catch (error) {
      if (isAbort(error)) throw error
      const answer = await keptAnswer()
      options.onOffline(answer?.savedAt)
      if (answer) return shown(answer)
      throw error
    } finally {
      clearTimeout(timer)
    }
  }
}
