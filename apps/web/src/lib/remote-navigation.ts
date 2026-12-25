/**
 * Where Octy's pages live: the four destinations, the paths the worker gates, the paths that moved,
 * and the conversation Agents comes back to. No component or browser import: the worker reads the
 * path rules at its entry.
 */

/** The four destinations, in the order the bottom bar and the rail show them. */
export const REMOTE_DESTINATIONS = [
  { id: 'home', to: '/home', label: 'Home' },
  { id: 'agents', to: '/agents', label: 'Agents' },
  { id: 'tasks', to: '/tasks', label: 'Tasks' },
  { id: 'machines', to: '/machines', label: 'Machines' },
] as const

export type RemoteDestinationId = (typeof REMOTE_DESTINATIONS)[number]['id']

/** Where Octy opens: the root and sign-in send you here. */
export const OCTY_HOME = '/home'

/**
 * The first segment of every Octy page. A section owns everything below it, so a new page needs a
 * row only when it starts a section.
 */
export const REMOTE_SECTIONS: readonly string[] = Object.freeze([
  '/home',
  '/approvals',
  '/agents',
  '/tasks',
  '/machines',
  '/dev',
  '/connections',
  '/settings',
])

/** Which destination a page that is not under its own tab belongs to. */
const SECTION_DESTINATION: Readonly<Record<string, RemoteDestinationId>> = {
  '/home': 'home',
  '/approvals': 'home',
  '/agents': 'agents',
  '/tasks': 'tasks',
  '/machines': 'machines',
  '/dev': 'machines',
}

const section = (pathname: string) => /^\/[^/]*/.exec(pathname)?.[0] ?? ''

/** Whether a path is one of Octy's pages, each of which needs a signed-in account. */
export function isRemoteDocumentPath(pathname: string): boolean {
  return REMOTE_SECTIONS.includes(section(pathname))
}

/** The destination to mark as current; nothing for Connections and Settings, which sit beside them. */
export function remoteDestinationFor(pathname: string): RemoteDestinationId | undefined {
  return SECTION_DESTINATION[section(pathname)]
}

/**
 * Pages that moved, by exact path; `/chat/<workspace>/<conversation>` moves with its ids. Links in
 * mail, bookmarks and installed desktop versions still name the old paths.
 */
const REMOTE_PATH_REDIRECTS: Readonly<Record<string, string>> = Object.freeze({
  '/today': '/home',
  '/chat': '/agents',
  '/team': '/settings/team',
  '/me': '/settings',
})

const MOVED_CONVERSATION = /^\/chat(\/[^/]+\/[^/]+)$/

/** The current path of a page that moved, or `null` when the path did not. */
export function movedRemotePath(pathname: string): string | null {
  const path = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname
  if (Object.hasOwn(REMOTE_PATH_REDIRECTS, path)) return REMOTE_PATH_REDIRECTS[path]!
  const conversation = MOVED_CONVERSATION.exec(path)
  return conversation ? `/agents${conversation[1]}` : null
}

/** Where a desktop Settings section (`#settings/<section>`) is answered here; `null` for no such hash. */
export function remoteSettingsPath(hash: string): string | null {
  const name = /^#?settings\/([a-z-]+)$/.exec(hash)?.[1]
  if (!name) return null
  if (name === 'machines') return '/machines/pair'
  if (name === 'machine-providers' || name === 'machine-octy') return '/connections/providers'
  return '/settings'
}

export type ConversationRef = Readonly<{
  workspaceId: string
  channelId: string
}>

const CONVERSATION_PATH = /^\/agents\/([^/]+)\/([^/]+)\/?$/

/** The conversation a path opens. */
export function conversationAt(pathname: string): ConversationRef | undefined {
  const match = CONVERSATION_PATH.exec(pathname)
  if (!match) return undefined
  try {
    return {
      workspaceId: decodeURIComponent(match[1]!),
      channelId: decodeURIComponent(match[2]!),
    }
  } catch {
    return undefined
  }
}

const LAST_CONVERSATION_KEY = 'octy:last-conversation'

type KeyValueStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

const browserStore = (): KeyValueStore | undefined => {
  try {
    return globalThis.localStorage
  } catch {
    return undefined
  }
}

/** The conversation last open in this browser. Ids only: never a title or a message. */
export function readLastConversation(
  store: KeyValueStore | undefined = browserStore()
): ConversationRef | undefined {
  try {
    const value: unknown = JSON.parse(store?.getItem(LAST_CONVERSATION_KEY) ?? 'null')
    if (typeof value !== 'object' || value === null) return undefined
    const { workspaceId, channelId } = value as Partial<ConversationRef>
    return typeof workspaceId === 'string' && typeof channelId === 'string'
      ? { workspaceId, channelId }
      : undefined
  } catch {
    return undefined
  }
}

/** Keeps the open conversation, or forgets it (`undefined`: sign-out, or it no longer opens). */
export function writeLastConversation(
  conversation: ConversationRef | undefined,
  store: KeyValueStore | undefined = browserStore()
): void {
  try {
    if (conversation) store?.setItem(LAST_CONVERSATION_KEY, JSON.stringify(conversation))
    else store?.removeItem(LAST_CONVERSATION_KEY)
  } catch {
    // Private windows and full storage refuse writes; Agents then opens on its list.
  }
}
