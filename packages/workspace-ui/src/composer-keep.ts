import { NEW_CONVERSATION_DRAFT, workspaceStore, type WorkspaceState } from '@adea-ai/state'
import type { PendingOpening } from './pending-openings'

/**
 * What belongs to a conversation's unsent message beside its text, kept in the workspace store's
 * drafts under these keys, so it is saved, restored and scoped to its account as the text is:
 * the attached Artifacts, the retry key of a send with no answer yet, the host a new conversation
 * went to, and its opening message until it is acknowledged.
 */
const KINDS = ['attachments', 'submission', 'host', 'opening'] as const
type Kind = (typeof KINDS)[number]

const composerKeepKey = (kind: Kind, channelId: string) => `${kind}:${channelId}`

/** Whether a drafts key holds one of these rather than text a person typed. */
export function isComposerKeepKey(key: string): boolean {
  return KINDS.some((kind) => key.startsWith(`${kind}:`))
}

/** The drafts keys that belong to a conversation's text: its attached Artifacts and its retry key. */
export const besideDraft = (channelId: string): readonly string[] => [
  composerKeepKey('attachments', channelId),
  composerKeepKey('submission', channelId),
]

function parsed(text: string | undefined): unknown {
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** The kept value of `kind`, writes queued in this tick included. */
const kept = (kind: Kind, channelId: string) =>
  parsed(workspaceStore.snapshot().drafts[composerKeepKey(kind, channelId)]) as
    | Record<string, unknown>
    | undefined

function keep(kind: Kind, channelId: string, value: unknown) {
  const key = composerKeepKey(kind, channelId)
  const text = value === undefined ? '' : JSON.stringify(value)
  if ((workspaceStore.snapshot().drafts[key] ?? '') !== text)
    workspaceStore.getState().setDraft(key, text)
}

function parseKeptAttachments(text: string | undefined): readonly string[] | undefined {
  const ids = parsed(text)
  return Array.isArray(ids) && ids.every((id) => typeof id === 'string') ? ids : undefined
}

/** The Artifacts attached to a conversation's draft, those from before a restart included. */
export const attachmentsOf = (
  state: Pick<WorkspaceState, 'draftAttachments' | 'drafts'>,
  channelId: string
): readonly string[] => [
  ...(state.draftAttachments[channelId] ??
    parseKeptAttachments(state.drafts[composerKeepKey('attachments', channelId)]) ??
    []),
]

/** Attaches `ids` to a conversation's draft, now and after a restart. */
export function keepAttachments(channelId: string, ids: readonly string[]) {
  workspaceStore.getState().changeDraftAttachments(channelId, () => ids)
  keep('attachments', channelId, ids.length ? ids : undefined)
}

export const changeAttachments = (
  channelId: string,
  change: (ids: readonly string[]) => readonly string[]
) => keepAttachments(channelId, change(attachmentsOf(workspaceStore.snapshot(), channelId)))

/** Where the composer's submission identity keeps its keys, by conversation. */
export const keptSubmissionKeys = {
  get(channelId: string) {
    const value = kept('submission', channelId)
    return typeof value?.signature === 'string' && typeof value.key === 'string'
      ? { signature: value.signature, key: value.key }
      : undefined
  },
  set: (channelId: string, value: Readonly<{ signature: string; key: string }>) =>
    keep('submission', channelId, value),
  delete: (channelId: string) => keep('submission', channelId, undefined),
}

/** Where the first message of a new conversation went, by its retry key; no session is the Pi host. */
export type KeptHost = Readonly<{
  key: string
  started?: Readonly<{ session: string; conversation: string }> | undefined
}>
export const keptHost = {
  get(): KeptHost | undefined {
    const value = kept('host', NEW_CONVERSATION_DRAFT)
    if (typeof value?.key !== 'string') return undefined
    const { session, conversation } = (value.started ?? {}) as Record<string, unknown>
    return typeof session === 'string' && typeof conversation === 'string'
      ? { key: value.key, started: { session, conversation } }
      : { key: value.key }
  },
  set: (value: KeptHost | undefined) => keep('host', NEW_CONVERSATION_DRAFT, value),
}

/** The opening messages this workspace's record holds, and where a new one is written. */
export const keptOpenings = {
  read(): readonly PendingOpening[] {
    return Object.keys(workspaceStore.snapshot().drafts)
      .filter((key) => key.startsWith('opening:'))
      .flatMap((key) => {
        const channelId = key.slice('opening:'.length)
        const value = kept('opening', channelId) as Partial<PendingOpening> | undefined
        const submission = value?.submission
        return submission &&
          typeof submission.bodyText === 'string' &&
          typeof submission.idempotencyKey === 'string' &&
          Array.isArray(submission.artifactIds) &&
          Array.isArray(submission.mentions)
          ? [{ ...value, channelId, submission }]
          : []
      })
  },
  write: (channelId: string, opening: PendingOpening | undefined) =>
    keep('opening', channelId, opening),
}
