// Workspace-paid chats in this computer's Roam. Without a shared workspace `scope` is
// undefined: this then asks for no ticket and leaves Roam's own files alone.
//
// A signed-in workspace pays only while Adea's server gives this person a ticket for it. Any other
// answer leaves its chats to the person's own account, where agents only answer. The limit itself is kept by the server, for each request.
//
// Where a workspace does not pay, its groups may run on the account of this computer's owner. So
// `pays` tells a workspace that does not from one that does and can't right now.
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import type { Scope } from '../dev-runtime/channel/identity'
import { writeFileDurably } from '../durable-file'
import {
  createRoamWorkspaceTicket,
  RoamWorkspaceRefused,
  ROAM_WORKSPACE_PROVIDER,
  type RoamWorkspaceProvider,
  withRoamWorkspaceProvider,
} from './roam-workspace-provider'

/** One request to Adea's server as the signed-in person. */
export type RoamWorkspaceCloud = (
  method: string,
  path: string
) => Promise<Readonly<{ status: number; body: unknown }>>

type Grant = Readonly<{
  ticket: string
  expiresAt: string
  provider: RoamWorkspaceProvider
}>
type Open = {
  readonly scope: Scope
  readonly key: string
  readonly ticket: ReturnType<typeof createRoamWorkspaceTicket>
  /** Set once the first ticket is in place. Roam is started for exactly this. */
  provider: RoamWorkspaceProvider | undefined
  offered: RoamWorkspaceProvider | undefined
  /** The newest ticket, for what this computer itself asks the endpoint. */
  current: string | undefined
}

/** A chat in Roam, as its bridge names it. */
export type RoamPaidChat = Readonly<{ session: string; conversation: string }>

const RETRY_MS = 60_000
/** Adea's server: the workspace pays for its chats, but has nothing left for this person now. */
const NOTHING_LEFT = 'workspace_spending_not_approved'
const END_MS = 5_000
const RECEIPT_MS = 15_000

const keyOf = (scope: Scope) => [scope.accountId, scope.workspaceId, scope.runtimeNodeId].join('\n')

export type RoamWorkspaceLaunch = ReturnType<typeof createRoamWorkspaceLaunch>

export function createRoamWorkspaceLaunch(
  options: Readonly<{
    /** The profile's data directory. The ticket is kept in it, apart from Roam's own files. */
    dataDir: string
    /** The signed-in workspace in use, or undefined for one that must not pay here. */
    scope: () => Scope | undefined
    /** Undefined when nobody is signed in. */
    cloud: () => RoamWorkspaceCloud | undefined
    /** Who pays has changed by itself: the owner looks again. */
    changed: () => void
    fetch?: typeof fetch
    retryMs?: number
  }>
) {
  const ticketPath = join(options.dataDir, 'roam-ticket', 'ticket')
  // One that an earlier start of Adea left behind when it died. It runs out by itself.
  rmSync(ticketPath, { force: true })
  let open: Open | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let ending: Promise<unknown> = Promise.resolve()
  /** The workspace that is asked about again soon, and whether it is known to pay. */
  let waiting: Readonly<{ key: string; pays: 'unknown' | 'not_now' }> | undefined
  /** The last refusal was `NOTHING_LEFT`. */
  let empty = false

  async function ask(scope: Scope): Promise<Grant> {
    const cloud = options.cloud()
    if (!cloud) throw new RoamWorkspaceRefused()
    const path = `/api/v1/workspaces/${encodeURIComponent(scope.workspaceId)}/roam-spending/ticket`
    const { status, body } = await cloud('POST', path)
    empty = status === 403 && (body as { error?: unknown } | null)?.error === NOTHING_LEFT
    // 503 is the one answer that says to ask again. 404 is a server that offers no such thing.
    if (status >= 400 && status < 500 && status !== 429) throw new RoamWorkspaceRefused()
    if (status !== 200) throw new Error('ROAM_WORKSPACE_TICKET_UNAVAILABLE')
    return grantOf(body, ticketPath)
  }

  /** Holding the ticket is all this needs, so it also works once the person has signed out. */
  async function endAtServer(provider: RoamWorkspaceProvider, ticket: string): Promise<void> {
    await (options.fetch ?? fetch)(`${provider.baseUrl}/tickets/current`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${ticket}` },
      redirect: 'error',
      signal: AbortSignal.timeout(END_MS),
    })
  }

  function close(): void {
    clearTimeout(retry)
    waiting = undefined
    const closing = open
    open = undefined
    if (closing) ending = Promise.all([ending, closing.ticket.stop()])
  }

  function askLater(scope: Scope, pays: 'unknown' | 'not_now'): void {
    waiting = { key: keyOf(scope), pays }
    retry = setTimeout(options.changed, options.retryMs ?? RETRY_MS)
    retry.unref?.()
  }

  function begin(scope: Scope): Open {
    const next: Open = {
      scope: { ...scope },
      key: keyOf(scope),
      provider: undefined,
      offered: undefined,
      current: undefined,
      ticket: createRoamWorkspaceTicket({
        path: ticketPath,
        async issue() {
          const { provider, ticket, expiresAt } = await ask(next.scope)
          const end = () => endAtServer(provider, ticket)
          // Roam was started for the first answer, so another model or address needs a new start.
          if (next.provider && JSON.stringify(next.provider) !== JSON.stringify(provider)) {
            await end().catch(() => {})
            throw new RoamWorkspaceRefused()
          }
          next.offered = provider
          next.current = ticket
          return { ticket, expiresAt, end }
        },
        refused() {
          if (open !== next) return
          const started = next.provider !== undefined
          close()
          if (empty) askLater(next.scope, 'not_now')
          if (started) options.changed()
        },
      }),
    }
    return next
  }

  /** What Control Plane has on record for one request for a new chat. */
  async function receipt(
    method: 'POST' | 'PUT',
    path: string,
    body: object
  ): Promise<RoamPaidChat | undefined> {
    const paying = open
    if (!paying?.provider || !paying.current) throw new RoamWorkspaceRefused()
    const answer = await (options.fetch ?? fetch)(`${paying.provider.baseUrl}/${path}`, {
      method,
      headers: { authorization: `Bearer ${paying.current}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(RECEIPT_MS),
    })
    if (answer.status === 403) throw new RoamWorkspaceRefused()
    if (answer.status !== 200 && answer.status !== 409)
      throw new Error('ROAM_WORKSPACE_RECEIPT_UNAVAILABLE')
    const { chat } = (await answer.json()) as { chat?: RoamPaidChat }
    return chat
  }

  return {
    /** Asks for the right to make one new chat. The chat, when this request made it before. */
    openChat: (requestId: string) => receipt('POST', 'conversations', { requestId }),
    /** Puts the chat on record. The answer is the first one that was put there for this request. */
    bindChat: (requestId: string, { session, conversation }: RoamPaidChat) =>
      receipt('PUT', `conversations/${encodeURIComponent(requestId)}`, { session, conversation }),
    /**
     * Follows the workspace in use. What no longer pays has lost its ticket file before this
     * returns; the promise also waits for the server to have ended it, and for a new answer.
     */
    async sync(active: boolean): Promise<void> {
      const scope = active ? options.scope() : undefined
      if (open ? !scope || open.key !== keyOf(scope) : waiting && !scope) close()
      const ended = ending
      if (scope && !open) {
        // Until there is an answer, what was known of this workspace stays.
        clearTimeout(retry)
        if (waiting?.key !== keyOf(scope)) waiting = undefined
        const next = (open = begin(scope))
        const ready = await next.ticket.refresh()
        if (open === next && ready) {
          next.provider = next.offered
          waiting = undefined
        } else if (open === next) {
          close()
          askLater(scope, 'unknown')
        }
      }
      await ended
    },
    /** The workspace that pays now, or undefined. */
    scope: (): Scope | undefined => (open?.provider ? open.scope : undefined),
    /** Why the open workspace has no `scope` though it may pay: its server gave no answer, or it has
     * nothing left now. Undefined when it does not pay. */
    pays(): 'unknown' | 'not_now' | undefined {
      const scope = options.scope()
      return scope && waiting?.key === keyOf(scope) ? waiting.pays : undefined
    },
    /** Before Roam starts, and after it stopped: its file names the workspace only while it pays. */
    provide(instance: string, scope: Scope | undefined): void {
      const path = join(instance, 'models.json')
      const paying =
        open?.provider && scope && open.key === keyOf(scope) ? open.provider : undefined
      const current = existsSync(path) ? readFileSync(path, 'utf8') : undefined
      if (!paying && !current?.includes(ROAM_WORKSPACE_PROVIDER)) return
      const next = withRoamWorkspaceProvider(current, paying)
      if (next !== current) writeFileDurably(path, next, { mode: 0o600, directoryMode: 0o700 })
    },
  }
}

function grantOf(body: unknown, ticketPath: string): Grant {
  const value = (body ?? {}) as Record<string, unknown>
  const { ticket, expiresAt, alias, endpoint, maximumInputTokens, maximumOutputTokens } = value
  if (
    typeof ticket !== 'string' ||
    typeof expiresAt !== 'string' ||
    typeof alias !== 'string' ||
    typeof endpoint !== 'string' ||
    typeof maximumInputTokens !== 'number' ||
    typeof maximumOutputTokens !== 'number'
  )
    throw new Error('ROAM_WORKSPACE_TICKET_INVALID')
  const provider: RoamWorkspaceProvider = {
    baseUrl: endpoint,
    ticketPath,
    model: {
      id: alias,
      name: 'Workspace',
      contextWindow: maximumInputTokens,
      maxTokens: maximumOutputTokens,
    },
  }
  // Refuses an address in the clear before the ticket is ever sent to it.
  withRoamWorkspaceProvider(undefined, provider)
  return { ticket, expiresAt, provider }
}
