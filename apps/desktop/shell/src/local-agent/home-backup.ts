import { messageStatusText } from '@adea-ai/api-client'
import type { ContentSeal } from '@adea-ai/runtime-gateway-protocol/content-key'

import type { LeadTurnRuntimeState } from '../../../../../packages/api-client/src/lead-turns'
import type {
  Project,
  RuntimeEvent,
  RuntimeSession,
  Scope,
} from '../../../../../packages/types/src/dev-runtime'
import type { MessageSenderRef, SealedMessageBody } from '../../../../../packages/types/src/index'
import { filteredTranscriptText } from '../dev-runtime/harness/transcript-content'
import {
  decryptHomeBackup,
  encryptHomeBackup,
  HomeBackupError,
  HOME_BACKUP_MAX_ROWS,
  HOME_BACKUP_TEXT_LIMIT,
  invalid,
  object,
  oneOf,
  rows,
  text,
} from './home-backup-format'
import { roamSaid, type RoamChat, type RoamHistoryAccess } from '../pi-device/roam-history'
import { projectChannelKey, type ProjectConversationAuthorization } from './project-conversations'
import type { LocalAgentStore, StoredChannel, StoredMessage } from './store'

const HISTORY_ID = 'home-backup-history'
const ID = /^[A-Za-z0-9._:-]{1,128}$/
const LEAD_STATES = ['completed', 'failed', 'cancelled', 'timed_out', 'unknown'] as const

type DevSource = Readonly<{
  projects: readonly Project[]
  sessions: readonly RuntimeSession[]
  events: readonly RuntimeEvent[]
}>

function id(value: unknown): string {
  const checked = text(value, 128)
  if (!ID.test(checked)) return invalid()
  return checked
}

function nullableId(value: unknown): string | null {
  return value === null ? null : id(value)
}

function number(value: unknown, min: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) return invalid()
  return value
}

function date(value: unknown): string {
  const checked = text(value, 40)
  if (!Number.isFinite(Date.parse(checked)) || new Date(checked).toISOString() !== checked)
    return invalid()
  return checked
}

function bool(value: unknown): boolean {
  if (typeof value !== 'boolean') return invalid()
  return value
}

function portableText(value: unknown, limit: number): string {
  const raw = text(value, limit)
  return filteredTranscriptText(raw)
    .replace(/\b(?:gh[pousr]_|github_pat_|glpat-)[A-Za-z0-9_-]{8,}/gi, '[secret redacted]')
    .replace(/file:\/\/[^\s`"'<>]+/gi, '[private path]')
    .replace(/(?:[A-Za-z]:[\\/]|\\\\)[^\s`"'<>]+/g, '[private path]')
    .replace(/(?<![\w:/])\/(?!\/)[^\s`"'<>]+/g, '[private path]')
}

function projectFrom(value: unknown) {
  const row = object(value)
  return {
    id: id(row.id),
    name: portableText(row.name, 128),
    createdAt: date(row.createdAt),
    updatedAt: date(row.updatedAt),
    sortOrder: number(row.sortOrder, 0),
    lifecycleState: oneOf(row.lifecycleState, ['active', 'archived']),
    repoIds: rows(row.repoIds, id),
  }
}

function channelFrom(value: unknown) {
  const row = object(value)
  const kind = oneOf(row.kind, ['project', 'direct_agent', 'group'])
  const projectId = nullableId(row.projectId)
  if ((kind === 'project') !== Boolean(projectId)) return invalid()
  return {
    id: id(row.id),
    kind,
    title: portableText(row.title, 512),
    lifecycleState: oneOf(row.lifecycleState, ['active', 'archived']),
    visibility: oneOf(row.visibility, ['workspace', 'participants']),
    sortOrder: number(row.sortOrder, 0),
    createdAt: date(row.createdAt),
    updatedAt: date(row.updatedAt),
    projectId,
    primary: kind === 'project' && bool(row.primary),
  }
}

function messageFrom(value: unknown) {
  const row = object(value)
  const deleted = bool(row.deleted)
  if (deleted && row.body !== null) return invalid()
  return {
    id: id(row.id),
    channelId: id(row.channelId),
    sequence: number(row.sequence, 1),
    sender: oneOf(row.sender, ['user', 'agent', 'system']),
    body: row.body === null ? null : portableText(row.body, HOME_BACKUP_TEXT_LIMIT),
    field: oneOf(row.field, ['body', 'prompt']),
    replyToMessageId: nullableId(row.replyToMessageId),
    threadRootMessageId: nullableId(row.threadRootMessageId),
    deleted,
    deletedAt: row.deletedAt === null ? null : date(row.deletedAt),
    editedAt: row.editedAt === null ? null : date(row.editedAt),
    createdAt: date(row.createdAt),
    updatedAt: date(row.updatedAt),
  }
}

function turnFrom(value: unknown) {
  const row = object(value)
  return {
    id: id(row.id),
    channelId: id(row.channelId),
    messageId: id(row.messageId),
    publishedMessageId: nullableId(row.publishedMessageId),
    state: oneOf(row.state, LEAD_STATES),
    admittedAt: date(row.admittedAt),
  }
}

function sessionFrom(value: unknown) {
  const row = object(value)
  return {
    id: id(row.id),
    projectId: id(row.projectId),
    title: portableText(row.title, 512),
    transcript: rows(row.transcript, (entry) => {
      const item = object(entry)
      return {
        role: oneOf(item.role, ['user', 'assistant']),
        text: portableText(item.text, HOME_BACKUP_TEXT_LIMIT),
      }
    }),
  }
}

function uniqueById<T extends { id: string }>(items: readonly T[]): Map<string, T> {
  const indexed = new Map(items.map((item) => [item.id, item]))
  if (indexed.size !== items.length) return invalid()
  return indexed
}

function decode(value: unknown) {
  const row = object(value)
  const projects = rows(row.projects, projectFrom)
  const channels = rows(row.channels, channelFrom)
  const messages = rows(row.messages, messageFrom)
  const turns = rows(row.turns, turnFrom)
  const sessions = rows(row.sessions, sessionFrom)
  const projectIds = uniqueById(projects)
  const channelIds = uniqueById(channels)
  const messageIds = uniqueById(messages)
  uniqueById(turns)
  uniqueById(sessions)
  for (const channel of channels)
    if (channel.projectId && !projectIds.has(channel.projectId)) return invalid()
  for (const session of sessions) if (!projectIds.has(session.projectId)) return invalid()
  const primaryProjects = new Set<string>()
  for (const channel of channels) {
    if (!channel.primary || !channel.projectId) continue
    if (primaryProjects.has(channel.projectId)) return invalid()
    primaryProjects.add(channel.projectId)
  }
  const sequenceKeys = new Set<string>()
  for (const message of messages) {
    const slot = `${message.channelId}/${message.sequence}`
    if (sequenceKeys.has(slot) || !channelIds.has(message.channelId)) return invalid()
    sequenceKeys.add(slot)
    for (const reference of [message.replyToMessageId, message.threadRootMessageId]) {
      if (reference && messageIds.get(reference)?.channelId !== message.channelId) return invalid()
    }
  }
  for (const turn of turns) {
    if (
      messageIds.get(turn.messageId)?.channelId !== turn.channelId ||
      (turn.publishedMessageId &&
        messageIds.get(turn.publishedMessageId)?.channelId !== turn.channelId)
    )
      return invalid()
  }
  return { projects, channels, messages, turns, sessions }
}

type HomeData = ReturnType<typeof decode>
export type RestoredDevHistory = Pick<HomeData, 'projects' | 'sessions'>

function withinScope(scope: Scope, row: { scope: Scope }): boolean {
  return (
    row.scope.workspaceId === scope.workspaceId &&
    row.scope.accountId === scope.accountId &&
    row.scope.runtimeNodeId === scope.runtimeNodeId
  )
}

function transcript(events: readonly RuntimeEvent[]) {
  const lines: { role: 'user' | 'assistant'; text: string }[] = []
  let delta = ''
  const flush = () => {
    if (delta) lines.push({ role: 'assistant', text: delta })
    delta = ''
  }
  for (const event of events) {
    if (event.classification === 'credential' || event.classification === 'restricted_local')
      continue
    if (
      event.kind !== 'turn.user_input' &&
      event.kind !== 'turn.assistant_message' &&
      event.kind !== 'turn.assistant_delta'
    )
      continue
    const payload = object(event.payload)
    const value = typeof payload.text === 'string' ? payload.text : payload.delta
    if (typeof value !== 'string' || !value) continue
    if (event.kind === 'turn.assistant_delta') {
      delta += value
      if (delta.length > HOME_BACKUP_TEXT_LIMIT) throw new HomeBackupError('too_large')
    } else if (event.kind === 'turn.assistant_message') {
      delta = ''
      lines.push({ role: 'assistant', text: value })
    } else {
      flush()
      lines.push({ role: 'user', text: value })
    }
  }
  flush()
  return lines
}

const CHAT_TEXT_PART = 64 * 1024

/** A long answer becomes several messages. Redacted first: a cut must never split a secret. */
function textParts(whole: string): string[] {
  const safe = portableText(whole, Number.POSITIVE_INFINITY)
  const parts: string[] = []
  for (let from = 0; from < safe.length;) {
    let to = Math.min(from + CHAT_TEXT_PART, safe.length)
    const last = safe.charCodeAt(to - 1)
    if (to < safe.length && last >= 0xd800 && last <= 0xdbff) to -= 1
    parts.push(safe.slice(from, to))
    from = to
  }
  return parts
}

/**
 * One Pi Roam chat as an ordinary direct conversation, so a restored one opens in the history and any
 * Adea version that reads this format can restore it.
 */
async function chatRows(roam: RoamHistoryAccess, chat: RoamChat) {
  const messages = []
  let after = 0
  for (;;) {
    const { said, next, more } = await roamSaid(roam, chat.id, after)
    for (const { entry, role, text: whole, at } of said) {
      const createdAt = at === undefined ? chat.createdAt : new Date(at).toISOString()
      for (const [part, body] of textParts(whole).entries()) {
        messages.push({
          id: `${chat.id}:${entry}${part === 0 ? '' : `.${part}`}`,
          channelId: chat.id,
          sequence: messages.length + 1,
          sender: role === 'user' ? 'user' : 'agent',
          body,
          field: 'body',
          replyToMessageId: null,
          threadRootMessageId: null,
          deleted: false,
          deletedAt: null,
          editedAt: null,
          createdAt,
          updatedAt: createdAt,
        })
        if (messages.length > HOME_BACKUP_MAX_ROWS) throw new HomeBackupError('too_large')
      }
    }
    if (!more) break
    after = next
  }
  return {
    channel: {
      id: chat.id,
      kind: 'direct_agent',
      title: chat.title.slice(0, 512),
      lifecycleState: 'active',
      visibility: 'participants',
      sortOrder: 0,
      createdAt: chat.createdAt,
      updatedAt: chat.updatedAt,
      projectId: null,
      primary: false,
    },
    messages,
  }
}

export type DeviceHomeHistory = (scope: Scope) => DevSource

type HomeBackupOptions = Readonly<{
  store: LocalAgentStore
  authorize?: ProjectConversationAuthorization
  deviceHistory?: DeviceHomeHistory
  /** This machine's Pi Roam chats, once Roam was set up here. */
  roamHistory?: () => RoamHistoryAccess | undefined
  userId(): string
  leadAgentId(): string
  open(sealed: SealedMessageBody): Promise<string>
  seal(id: string, field: 'body' | 'prompt', value: string): Promise<SealedMessageBody>
  openField(id: string, field: string, seal: ContentSeal): Promise<string>
  sealField(id: string, field: string, content: string): Promise<ContentSeal>
}>

export function createHomeBackup(options: HomeBackupOptions) {
  const { store } = options
  let busy = false
  async function history(workspaceId: string): Promise<RestoredDevHistory> {
    const encoded = store.restoredHomeHistory(workspaceId)
    if (!encoded) return { projects: [], sessions: [] }
    return JSON.parse(
      await options.openField(HISTORY_ID, 'history', JSON.parse(encoded))
    ) as RestoredDevHistory
  }
  return async (input: unknown): Promise<unknown> => {
    if (busy) throw new HomeBackupError('unavailable')
    busy = true
    try {
      const request = object(input)
      const workspaceId = id(request.workspaceId)
      const operation = oneOf(request.operation, ['export', 'restore', 'history'])
      const access = await options.authorize?.(workspaceId).catch(() => undefined)
      if (!access) throw new HomeBackupError('unavailable')
      access.assertCurrent()
      if (operation === 'history') {
        const data = await history(workspaceId)
        access.assertCurrent()
        return data
      }
      const device = options.deviceHistory?.(access.scope)
      if (operation === 'export') {
        const saved = await history(workspaceId)
        access.assertCurrent()
        const stored = store.homeBackupRows(workspaceId, HOME_BACKUP_MAX_ROWS + 1)
        if (Object.values(stored).some((list) => list.length > HOME_BACKUP_MAX_ROWS))
          throw new HomeBackupError('too_large')
        const bindings = new Map(
          device?.projects
            .filter((row) => withinScope(access.scope, row))
            .map((row) => [row.id, row.repoIds])
        )
        const previous = new Map(saved.projects.map((row) => [row.id, row.repoIds]))
        const projects = store.listProjects(workspaceId).map((row) => ({
          ...row,
          repoIds: bindings.get(row.id) ?? previous.get(row.id) ?? [],
        }))
        const projectIds = new Set(projects.map((row) => row.id))
        const channels: unknown[] = stored.channels.flatMap((row) => {
          const binding = row.kind === 'project' ? store.projectChannelBinding(row.id) : undefined
          if (
            row.kind === 'project' &&
            (!binding || !withinScope(access.scope, binding) || !projectIds.has(binding.projectId))
          )
            return []
          return [
            { ...row, projectId: binding?.projectId ?? null, primary: binding?.primary ?? false },
          ]
        })
        const channelIds = new Set((channels as { id: string }[]).map((row) => row.id))
        const messages: unknown[] = []
        for (const row of stored.messages) {
          if (!channelIds.has(row.channelId)) continue
          messages.push({
            ...row,
            sender: row.sender.kind,
            // An answer has a seal of its own kind. The copy is sealed again as ordinary text.
            field: row.bodySealed?.field === 'prompt' ? 'prompt' : 'body',
            // A recorded status has no sealed body; the copy keeps it in the words it is shown in.
            body: row.deleted
              ? null
              : row.bodySealed
                ? await options.open(row.bodySealed)
                : row.bodyStatus && messageStatusText(row.bodyStatus),
          })
        }
        // A chat Roam can't read now is left out and counted, never silently missing.
        let omittedChats = 0
        const roam = options.roamHistory?.()
        for (const chat of (await roam?.chats(workspaceId)) ?? []) {
          if (channelIds.has(chat.id)) continue
          try {
            const rowsOfChat = await chatRows(roam!, chat)
            channels.push(rowsOfChat.channel)
            messages.push(...rowsOfChat.messages)
          } catch (error) {
            if (error instanceof HomeBackupError) throw error
            omittedChats += 1
          }
        }
        const turns = stored.turns
          .filter((row) => channelIds.has(row.channelId))
          .map((row) => ({
            id: row.intentId,
            channelId: row.channelId,
            messageId: row.messageId,
            admittedAt: row.admittedAt,
            publishedMessageId: row.status.publishedMessageId ?? null,
            state: LEAD_STATES.includes(
              row.status.state as LeadTurnRuntimeState & (typeof LEAD_STATES)[number]
            )
              ? row.status.state
              : 'unknown',
          }))
        const sessions = new Map(
          saved.sessions.filter((row) => projectIds.has(row.projectId)).map((row) => [row.id, row])
        )
        for (const row of device?.sessions ?? []) {
          if (!withinScope(access.scope, row) || !projectIds.has(row.projectId)) continue
          sessions.set(
            row.id,
            sessionFrom({
              id: row.id,
              projectId: row.projectId,
              title: row.displayName ?? 'Dev session',
              transcript: transcript(
                (device?.events ?? []).filter((event) => event.runtimeSessionId === row.id)
              ),
            })
          )
        }
        const file = await encryptHomeBackup(
          decode({ projects, channels, messages, turns, sessions: [...sessions.values()] }),
          request.passphrase
        )
        access.assertCurrent()
        return { file, ...(omittedChats > 0 ? { omittedChats } : {}) }
      }
      if (
        store.hasHomeBackupData(workspaceId) ||
        device?.projects.length ||
        device?.sessions.length ||
        (await options.roamHistory?.()?.chats(workspaceId))?.length
      )
        throw new HomeBackupError('not_empty')
      const data = decode(await decryptHomeBackup(request.file, request.passphrase))
      const restored: StoredMessage[] = []
      for (const row of data.messages) {
        const sender: MessageSenderRef =
          row.sender === 'user'
            ? { kind: 'user', userId: options.userId() }
            : row.sender === 'agent'
              ? { kind: 'agent', agentId: options.leadAgentId() }
              : { kind: 'system', systemId: 'restored-history' }
        restored.push({
          ...row,
          sender,
          bodySealed: row.body === null ? null : await options.seal(row.id, row.field, row.body),
          bodyStatus: null,
          mentions: [],
          version: 1,
          idempotencyKey: null,
        })
      }
      const sealed = await options.sealField(
        HISTORY_ID,
        'history',
        JSON.stringify({
          projects: data.projects,
          sessions: data.sessions,
        })
      )
      store.transaction(() => {
        access.assertCurrent()
        const current = options.deviceHistory?.(access.scope)
        if (
          store.hasHomeBackupData(workspaceId) ||
          current?.projects.length ||
          current?.sessions.length
        )
          throw new HomeBackupError('not_empty')
        for (const project of data.projects)
          store.insertProject({
            ...project,
            workspaceId,
            accent: null,
            iconKey: 'folder',
            sourceKind: 'none',
            visibility: 'workspace',
            version: 1,
          })
        for (const item of data.channels) {
          const row: StoredChannel = {
            ...item,
            agentId: item.kind === 'direct_agent' ? options.leadAgentId() : null,
            version: 1,
            idempotencyKey:
              item.primary && item.projectId
                ? projectChannelKey(access.scope, `primary:${item.projectId}`)
                : null,
          }
          if (item.projectId)
            store.insertProjectChannel(row, {
              scope: access.scope,
              projectId: item.projectId,
              primary: item.primary,
            })
          else store.insertChannel(row)
        }
        for (const message of restored) store.insertRestoredMessage(message)
        // Restored conversations are history: none of them is news to the person.
        for (const { id: channelId } of data.channels)
          store.saveReadState({
            channelId,
            lastReadSequence: store.latestSequence(channelId),
            manuallyUnread: false,
            readAt: null,
            updatedAt: null,
          })
        for (const row of data.turns)
          store.insertLeadTurn({
            channelId: row.channelId,
            intentId: row.id,
            messageId: row.messageId,
            requested: null,
            restored: true,
            admittedAt: row.admittedAt,
            status: {
              schemaVersion: 'adea-lead-turn/v1',
              intentId: row.id,
              messageId: row.messageId,
              availability: 'unavailable',
              state: row.state,
              ...(row.publishedMessageId ? { publishedMessageId: row.publishedMessageId } : {}),
            },
          })
        store.insertRestoredHomeHistory(workspaceId, JSON.stringify(sealed))
      })
      return { conversations: data.channels.length, sessions: data.sessions.length }
    } finally {
      busy = false
    }
  }
}
