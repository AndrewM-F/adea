// A separate, offline read projection for an explicitly granted legacy conversation snapshot.
// New native Roam sessions are not mapped to these historical IDs. This reader is not a router
// fallback, cutover switch, key provider, or implementation of the live LocalAgent write API.
import {
  isMessageBodyStatus,
  isPrincipalRef,
  isSealedMessageBody,
  type MessageSenderRef,
} from '../../../../../packages/types/src/index'
import type { Scope } from '../../../../../packages/types/src/dev-runtime'
import {
  projectConversationVisible,
  sameScope,
  type ProjectConversationAccess,
} from './project-conversations'
import type { LocalAgentRequest, LocalAgentResponse } from './service'
import {
  openLocalAgentArchiveSnapshot,
  type LocalAgentArchiveSnapshot,
  type StoredChannel,
  type StoredMessage,
} from './store'

/** Host-provided descriptor, never caller input. The two workspace IDs have different meanings. */
export type LegacyArchiveSource = Readonly<{
  path: string
  snapshotSha256: string
  scope: Scope
  contentWorkspaceId: string
}>

// A separate grant must bind the trusted snapshot itself as well as the original app scope.
type LegacyArchiveGrant = ProjectConversationAccess & Readonly<{ snapshotSha256: string }>
type LegacyArchiveAuthorization = (
  source: Readonly<{ scope: Scope; snapshotSha256: string }>
) => Promise<LegacyArchiveGrant>

const ID = /^[A-Za-z0-9._:-]{1,128}$/
const PAGE_MAX = 100
const CHANNEL_MAX = 1000
const ok = (status: number, body: unknown): LocalAgentResponse => ({ handled: true, status, body })
const error = (status: number, code: string) => ok(status, { code })
const success = (value: unknown) => ok(200, { source: 'legacy_archive', value })

function numeric(query: URLSearchParams, key: string): number | undefined {
  const value = query.get(key)
  if (value === null) return undefined
  if (!/^\d{1,16}$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new Error('invalid_request')
  return Number(value)
}

function queryKeys(query: URLSearchParams, allowed: readonly string[]) {
  for (const key of query.keys()) {
    if (!allowed.includes(key) || query.getAll(key).length !== 1) throw new Error('invalid_request')
  }
}

function page(query: URLSearchParams, exporting = false) {
  queryKeys(
    query,
    exporting
      ? ['limit', 'afterSequence']
      : ['limit', 'afterSequence', 'beforeSequence', 'tail', 'threadRootMessageId']
  )
  const limit = numeric(query, 'limit') ?? 50
  const afterSequence = numeric(query, 'afterSequence')
  const beforeSequence = numeric(query, 'beforeSequence')
  const tail = query.get('tail')
  const threadRootMessageId = query.get('threadRootMessageId') ?? undefined
  if (
    limit < 1 ||
    limit > PAGE_MAX ||
    (afterSequence !== undefined && beforeSequence !== undefined) ||
    (tail !== null && tail !== 'true') ||
    (tail && (beforeSequence !== undefined || afterSequence !== undefined)) ||
    (threadRootMessageId !== undefined && !ID.test(threadRootMessageId))
  )
    throw new Error('invalid_request')
  return {
    limit,
    ...(afterSequence === undefined ? {} : { afterSequence }),
    ...(beforeSequence === undefined ? {} : { beforeSequence }),
    ...(tail ? { tail: true } : {}),
    ...(threadRootMessageId === undefined ? {} : { threadRootMessageId }),
  }
}

function channelVisible(
  store: LocalAgentArchiveSnapshot,
  channel: StoredChannel,
  access: ProjectConversationAccess
) {
  return (
    !channel.idempotencyKey?.startsWith('messaging:') &&
    projectConversationVisible(store, channel, access)
  )
}

function channelProjection(store: LocalAgentArchiveSnapshot, channel: StoredChannel) {
  const { idempotencyKey: _key, ...summary } = channel
  const binding = store.projectChannelBinding(channel.id)
  return {
    ...summary,
    // The lead has no agent record of its own.
    ...(channel.kind === 'direct_agent' && channel.agentId
      ? { agentName: store.agentName(channel.agentId) ?? 'Octy' }
      : {}),
    ...(channel.kind === 'project' && binding
      ? { projectId: binding.projectId, isPrimaryProjectChannel: binding.primary }
      : {}),
    agentIds: store.channelAgents(channel.id),
    readState: store.readState(channel.id),
    latestSequence: store.latestSequence(channel.id),
  }
}

function messageProjection(
  store: LocalAgentArchiveSnapshot,
  message: StoredMessage,
  contentWorkspaceId: string
) {
  const { idempotencyKey: _key, ...summary } = message
  const seal = message.bodySealed
  // A body is bound to its own message, whatever its field: a person's prompt to an agent, or an
  // answer restored from a backup. Other agent answers retain the original prompt's AAD tuple.
  const prompt =
    isSealedMessageBody(seal) && seal.messageId !== message.id
      ? store.message(seal.messageId)
      : undefined
  const validBinding =
    isSealedMessageBody(seal) &&
    (seal.messageId === message.id ||
      (message.sender.kind === 'agent' &&
        (seal.field === 'answer' || seal.field.startsWith('conclusion:')) &&
        prompt?.sender.kind === 'user' &&
        prompt.channelId === message.channelId &&
        prompt.sequence < message.sequence))
  // Sealed for another workspace: this is not the archive that was granted.
  if (isSealedMessageBody(seal) && seal.workspaceId !== contentWorkspaceId)
    throw new Error('legacy_archive_unavailable')
  // What cannot be read is left out of this message alone, never of the others on its page.
  const { bodyStatus } = message
  const whole =
    !message.deleted &&
    !(seal && bodyStatus) &&
    (!seal || validBinding) &&
    (!bodyStatus || isMessageBodyStatus(bodyStatus))
  const sender: MessageSenderRef =
    isPrincipalRef(message.sender) && ['user', 'agent', 'system'].includes(message.sender.kind)
      ? message.sender
      : { kind: 'system', systemId: 'unreadable' }
  const mentions = Array.isArray(message.mentions)
    ? message.mentions.filter(
        (mention) => isPrincipalRef(mention) && ['user', 'agent'].includes(mention.kind)
      )
    : []
  const senderName =
    sender.kind === 'agent' && sender.agentId
      ? // The lead has no agent record of its own.
        (store.agentName(sender.agentId) ?? 'Octy')
      : undefined
  return {
    ...summary,
    sender,
    mentions,
    bodySealed: whole ? seal : null,
    bodyStatus: whole ? bodyStatus : null,
    addressedAgentIds: store.messageAddress(message.id) ?? [],
    ...(senderName ? { senderName } : {}),
    replies: message.threadRootMessageId ? 0 : store.threadReplies(message.channelId, message.id),
  }
}

/**
 * The caller must supply a separately authorized archive-owner grant, not a native Roam session
 * or a renderer-provided descriptor. The fence is checked on both sides of every snapshot read.
 * Returns only this archive's sealed metadata and historical IDs. No key, execution, or write API.
 */
export function createLegacyArchiveReader(
  source: LegacyArchiveSource,
  authorizeArchive: LegacyArchiveAuthorization
) {
  const trusted = { ...source, scope: Object.freeze({ ...source.scope }) }
  const archiveIdentity = Object.freeze({
    scope: trusted.scope,
    snapshotSha256: trusted.snapshotSha256,
  })
  return {
    async request(request: LocalAgentRequest): Promise<LocalAgentResponse> {
      if (request.method !== 'GET') return error(405, 'archive_read_only')
      let url: URL
      let parts: string[]
      try {
        if (
          !request.path.startsWith('/v1/workspaces/') ||
          /[\\#]/.test(request.path) ||
          request.path.length > 4096
        )
          return error(404, 'not_found')
        url = new URL(request.path, 'http://127.0.0.1')
        // Check the original path as well as decoded segments; dot-segment normalization must not
        // move a route into another workspace.
        parts = request.path.split('?')[0]!.split('/').slice(1).map(decodeURIComponent)
        if (
          parts.some((part) => !ID.test(part) || part === '.' || part === '..') ||
          parts[0] !== 'v1' ||
          parts[1] !== 'workspaces' ||
          parts[2] !== trusted.scope.workspaceId
        )
          return error(404, 'not_found')
      } catch {
        return error(400, 'invalid_request')
      }
      let access: LegacyArchiveGrant
      try {
        access = await authorizeArchive(archiveIdentity)
        if (
          !sameScope(access.scope, trusted.scope) ||
          access.snapshotSha256 !== trusted.snapshotSha256
        )
          return error(403, 'archive_unavailable')
        access.assertCurrent()
      } catch {
        return error(403, 'archive_unavailable')
      }
      let store: LocalAgentArchiveSnapshot | undefined
      try {
        const query = url.searchParams
        const [, , , resource, id, child] = parts
        if (parts.length > 6) return error(404, 'not_found')
        store = openLocalAgentArchiveSnapshot(trusted.path, trusted.snapshotSha256)
        const snapshot = store
        const visible = (channel: StoredChannel) => channelVisible(snapshot, channel, access)
        const project = (channel: StoredChannel) => channelProjection(snapshot, channel)
        const message = (item: StoredMessage) =>
          messageProjection(snapshot, item, trusted.contentWorkspaceId)
        const channels = () => {
          const all = snapshot.archiveChannels(CHANNEL_MAX + 1)
          if (all.length > CHANNEL_MAX) throw new Error('legacy_archive_unavailable')
          return all.filter(visible)
        }
        const result = (() => {
          if (resource === 'channels' && !id) {
            queryKeys(query, [])
            return success(channels().map(project))
          }
          if (resource === 'read-state' && !id) {
            queryKeys(query, ['channelIds'])
            const named = query.get('channelIds')
            const ids = named ? named.split(',') : []
            if (ids.length > PAGE_MAX || ids.some((entry) => !ID.test(entry)))
              throw new Error('invalid_request')
            return success(
              channels()
                .filter((channel) => named === null || ids.includes(channel.id))
                .map((channel) => snapshot.readState(channel.id))
            )
          }
          if (resource === 'messages' && id && !child) {
            queryKeys(query, [])
            const item = snapshot.message(id)
            const channel = item && snapshot.channel(item.channelId)
            return item && channel && visible(channel)
              ? success(message(item))
              : error(404, 'not_found')
          }
          if (resource !== 'channels' || !id) return error(404, 'not_found')
          const channel = snapshot.channel(id)
          if (!channel || !visible(channel)) return error(404, 'not_found')
          if (!child) {
            queryKeys(query, [])
            return success(project(channel))
          }
          if (child === 'messages') {
            const options = page(query)
            if (options.threadRootMessageId) {
              const root = snapshot.message(options.threadRootMessageId)
              if (!root || root.channelId !== channel.id || root.threadRootMessageId)
                return error(404, 'not_found')
            }
            const listed = snapshot.listMessages(channel.id, options)
            return success({ messages: listed.messages.map(message), more: listed.more })
          }
          if (child === 'archive-export') {
            const options = page(query, true)
            const records = snapshot.archiveMessages(
              channel.id,
              options.afterSequence ?? 0,
              options.limit + 1
            )
            const messages = records.slice(0, options.limit).map(message)
            return success({
              channel: project(channel),
              messages,
              nextAfterSequence: records.length > options.limit ? messages.at(-1)!.sequence : null,
            })
          }
          return error(404, 'not_found')
        })()
        store.close()
        const closed = store
        store = undefined
        closed.assertUnchanged()
        access.assertCurrent()
        return result
      } catch (cause) {
        return cause instanceof Error && cause.message === 'invalid_request'
          ? error(400, 'invalid_request')
          : error(503, 'archive_unavailable')
      } finally {
        store?.close()
      }
    },
  }
}

/** An explicitly selected historical source is never a live or hosted request. */
export const legacyArchiveUnavailable = () => error(503, 'archive_unavailable')

const canonicalArchive = /^(\/v1\/workspaces\/[^/?#]+)\/legacy-archive(?:[/?#]|$)/

// Preserve the reservation even when URL parsing would erase a dot segment or decode an alias.
// Reject the alias rather than redirecting it to an archive, live or hosted operation.
function reservedArchiveAlias(path: string): boolean {
  const stack: string[] = []
  const pathname = path
    .replace(/[\t\n\r]/g, '')
    .trim()
    .split(/[?#]/, 1)[0]!
    .replace(/^(?:[A-Za-z][A-Za-z0-9+.-]*:)?\/\/[^/\\]*/, '')
    .replaceAll('\\', '/')
  for (const raw of pathname.split('/')) {
    if (!raw) continue
    let segment = raw
    try {
      segment = decodeURIComponent(raw)
    } catch {
      // A later malformed segment cannot unreserve an already recognized route.
    }
    if (
      stack.length === 3 &&
      stack[0] === 'v1' &&
      stack[1] === 'workspaces' &&
      /^legacy-archive(?:[/\\?#]|$)/.test(segment)
    ) {
      return true
    }
    if (segment === '..') stack.pop()
    else if (segment !== '.') stack.push(segment)
  }
  return false
}

/**
 * The host opts in with a previously bound reader, not renderer paths, grants or credentials.
 * Only the explicit archive namespace selects it; the rest of the path is the original URL.
 */
export function routeLocalLegacyArchive(
  request: LocalAgentRequest,
  reader: ReturnType<typeof createLegacyArchiveReader> | undefined
): Promise<LocalAgentResponse> | undefined {
  const match = canonicalArchive.exec(request.path)
  if (!match) {
    if (reservedArchiveAlias(request.path)) return Promise.resolve(legacyArchiveUnavailable())
    return undefined
  }
  if (!reader || request.path.length > 4096) return Promise.resolve(legacyArchiveUnavailable())
  if (request.method !== 'GET') return Promise.resolve(error(405, 'archive_read_only'))
  const base = match[1]!
  const originalPath = base + request.path.slice(base.length + '/legacy-archive'.length)
  return reader
    .request({ method: 'GET', path: originalPath })
    .then((result) => (result.handled ? result : legacyArchiveUnavailable()))
    .catch(legacyArchiveUnavailable)
}
