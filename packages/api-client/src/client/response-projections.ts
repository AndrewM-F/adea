import type { MessageBodyStatus, OpenedMessage, SealedMessageBody } from '@adea-ai/types'

import type { createRelayContent } from '../relay-content'
import {
  runtimeNodeDeviceOnline,
  runtimeNodeInstall,
  runtimeNodeMachine,
  type ApiRuntimeNode,
  type ApiRuntimeNodesResponse,
} from '../runtime-connections'
import type { ApiAgentMemoryEntry, ApiMessagePage, ApiSealedAgentMemoryEntry } from './types'

type RelayContent = ReturnType<typeof createRelayContent>
type OpenedMessageContent = Pick<RelayContent, 'open'>
type OpenedFieldContent = Pick<RelayContent, 'openField'>

type ServedMessage = OpenedMessage & Readonly<{ bodyText?: string }>
type MutableMessage = { -readonly [K in keyof OpenedMessage]: OpenedMessage[K] }
type MutableMemoryEntry = { -readonly [K in keyof ApiAgentMemoryEntry]: ApiAgentMemoryEntry[K] } & {
  textSealed?: unknown
}
type MutableRuntimeNode = { -readonly [K in keyof ApiRuntimeNode]: ApiRuntimeNode[K] }

/** A recorded status, as the timeline shows it. */
export function messageStatusText(status: MessageBodyStatus): string {
  if (status.state === 'completed') return `Child ${status.role} completed.`
  if (status.state === 'failed') return `Child ${status.role} failed.`
  return `Child ${status.role} was cancelled.`
}

export type OpenedSealAccess = Readonly<{
  open(
    content: OpenedMessageContent,
    _workspaceId: string,
    seal: SealedMessageBody
  ): string | Promise<string>
  openField(
    content: OpenedFieldContent,
    _workspaceId: string,
    recordId: string,
    field: string,
    seal: Readonly<{ workspaceId: string; ckv: number; nonce: string; ciphertext: string }>
  ): string | Promise<string>
}>

/**
 * Calls the content's own open methods directly, so key lookup and the opened-body cache and its
 * eviction remain authoritative in the relay content implementation.
 */
export function createOpenedSealAccess(): OpenedSealAccess {
  return {
    open(content, _workspaceId, seal) {
      return content.open(seal)
    },
    openField(content, _workspaceId, recordId, field, seal) {
      return content.openField(recordId, field, seal)
    },
  }
}

/**
 * A served message as it is displayed, updating the freshly parsed message in place. Text the
 * server sends alongside is never shown: a body is only a recorded status or what this device opens.
 */
export function projectOpenedMessage(
  workspaceId: string,
  served: ServedMessage,
  content: OpenedMessageContent | undefined,
  access: OpenedSealAccess
): OpenedMessage | Promise<OpenedMessage> {
  const status = served.bodyStatus
  const sealed = served.bodySealed
  const message = served as MutableMessage
  if ('bodyText' in served) delete message.bodyText
  if (!status && !(sealed && content)) return message
  if (status) {
    message.bodyText = messageStatusText(status)
    return message
  }
  let opening: string | Promise<string>
  try {
    opening = access.open(content!, workspaceId, sealed!)
  } catch {
    return message
  }
  if (typeof opening === 'string') {
    message.bodyText = opening
    return message
  }
  return opening.then(
    (bodyText) => {
      message.bodyText = bodyText
      return message
    },
    () => message
  )
}

/** A page of served messages, updating the freshly parsed page and messages in place. */
export function projectOpenedMessagePage(
  workspaceId: string,
  page: ApiMessagePage,
  content: OpenedMessageContent | undefined,
  access: OpenedSealAccess
): ApiMessagePage | Promise<ApiMessagePage> {
  const served = page.messages as readonly ServedMessage[]
  let pending: Promise<OpenedMessage>[] | undefined
  for (let index = 0; index < served.length; index += 1) {
    const result = projectOpenedMessage(workspaceId, served[index]!, content, access)
    if (result instanceof Promise) (pending ??= []).push(result)
  }
  return pending === undefined ? page : Promise.all(pending).then(() => page)
}

/** One sealed memory entry, updated in place and opened only when the session holds its content key. */
export function projectOpenedMemoryEntry(
  workspaceId: string,
  stored: ApiSealedAgentMemoryEntry,
  content: OpenedFieldContent | undefined,
  access: OpenedSealAccess
): ApiAgentMemoryEntry | Promise<ApiAgentMemoryEntry> {
  const entry = stored as unknown as MutableMemoryEntry
  const textSealed = stored.textSealed
  delete entry.textSealed
  if (content && textSealed?.messageId === entry.id && textSealed.field === 'agent-memory') {
    let opening: string | Promise<string>
    try {
      opening = access.openField(content, workspaceId, entry.id, 'agent-memory', textSealed)
    } catch {
      entry.text = ''
      entry.unreadable = true
      return entry
    }
    if (typeof opening === 'string') {
      entry.text = opening
      return entry
    }
    return opening.then(
      (text) => {
        entry.text = text
        return entry
      },
      () => {
        entry.text = ''
        entry.unreadable = true
        return entry
      }
    )
  }
  entry.text = ''
  entry.unreadable = true
  return entry
}

export function projectOpenedMemoryEntries(
  workspaceId: string,
  stored: readonly ApiSealedAgentMemoryEntry[] | undefined,
  content: OpenedFieldContent | undefined,
  access: OpenedSealAccess
): readonly ApiAgentMemoryEntry[] | Promise<readonly ApiAgentMemoryEntry[]> {
  const entries = stored ?? []
  let pending: Promise<ApiAgentMemoryEntry>[] | undefined
  for (let index = 0; index < entries.length; index += 1) {
    const result = projectOpenedMemoryEntry(workspaceId, entries[index]!, content, access)
    if (result instanceof Promise) (pending ??= []).push(result)
  }
  const result = entries as unknown as readonly ApiAgentMemoryEntry[]
  return pending === undefined ? result : Promise.all(pending).then(() => result)
}

/**
 * The display/proof projection of runtime nodes as Adea lists them. Public keys and trust metadata
 * from the identity API do not enter the inventory cache.
 */
export function projectRuntimeNodes(
  nodes: readonly ApiRuntimeNodesResponse['nodes'][number][]
): ApiRuntimeNodesResponse['nodes'] {
  return nodes.map(
    ({
      id,
      controlPlaneRuntimeNodeRefId,
      kind,
      displayName,
      health,
      pairingState,
      lastProofAt,
      lastSeenAt,
      platform,
      softwareVersion,
      trustMetadata,
      machine: reportedMachine,
    }: ApiRuntimeNode & { trustMetadata?: unknown; machine?: unknown }) => {
      const install = runtimeNodeInstall(trustMetadata)
      const machine = runtimeNodeMachine(reportedMachine)
      const projected: MutableRuntimeNode = {
        id,
        controlPlaneRuntimeNodeRefId,
        kind,
        deviceOnline: runtimeNodeDeviceOnline(),
        displayName,
        health,
        pairingState,
        lastProofAt,
        lastSeenAt,
        platform,
        softwareVersion,
      }
      if (install) projected.install = install
      if (machine) projected.machine = machine
      return projected
    }
  )
}
