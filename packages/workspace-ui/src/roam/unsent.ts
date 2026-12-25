/*
 * What was typed in a Roam chat and not sent. It stands with the unsent text of every other chat, in
 * the workspace's own store: kept over a reload and a restart, and only for the account that wrote it.
 * Files that were added are not kept there; they end with the window.
 */
import { workspaceStore } from '@adea-ai/state'
import type { RoamMentionPart } from '@adea-ai/types/roam/mentions'
import type {
  RoamCreatedSession,
  RoamLocation,
  RoamModelChoice,
} from '@adea-ai/types/roam/sessions'

import { ROAM_BESIDE_DRAFT } from '../workspace-persistence-storage'
import { EMPTY_DRAFT, type RoamDraft, type RoamUnanswered } from './conversation-composer'

type Sent = NonNullable<RoamUnanswered['last']>
/** The session a first message went to, and what it was sent with. */
type RoamBegun = Readonly<{
  made: RoamCreatedSession & { location?: RoamLocation }
  model?: RoamModelChoice
  folder?: RoamLocation
}>
/** Beside the text: the names picked in it, the message that may have arrived already, and for a
 * new conversation the session it went to. */
type Beside = Readonly<{
  mentions: readonly RoamMentionPart[]
  last?: Sent | undefined
  begun?: RoamBegun | undefined
}>
type Texts = Readonly<Record<string, string>>

const NOTHING: Beside = { mentions: [] }

export const conversationDraftKey = (session: string, conversation: string) =>
  `roam:${session}:${conversation}`
export const newSessionDraftKey = (workspaceId: string) => `roam-new:${workspaceId}`

const isMention = (value: unknown): value is RoamMentionPart => {
  const part = value as Partial<Record<keyof RoamMentionPart, unknown>> | null
  return (
    part?.kind === 'mention' &&
    typeof part.type === 'string' &&
    typeof part.label === 'string' &&
    part.subject !== undefined
  )
}

const isBegun = (value: unknown): value is RoamBegun => {
  const made = (value as Partial<RoamBegun> | undefined)?.made
  return typeof made?.session === 'string' && typeof made.conversation === 'string'
}

function besideIn(texts: Texts, key: string): Beside {
  const kept = texts[ROAM_BESIDE_DRAFT + key]
  if (!kept) return NOTHING
  try {
    const { mentions, last, begun } = JSON.parse(kept) as Partial<Record<keyof Beside, unknown>>
    const sent = last as Partial<Sent> | undefined
    return {
      mentions: Array.isArray(mentions) ? mentions.filter(isMention) : [],
      ...(typeof sent?.words === 'string' && typeof sent.id === 'string'
        ? { last: { words: sent.words, id: sent.id } }
        : {}),
      ...(isBegun(begun) ? { begun } : {}),
    }
  } catch {
    return NOTHING
  }
}

function writeBeside(key: string, change: Partial<Beside>) {
  const texts = workspaceStore.snapshot().drafts
  const at = ROAM_BESIDE_DRAFT + key
  const { mentions, last, begun } = { ...besideIn(texts, key), ...change }
  const next = mentions.length || last || begun ? JSON.stringify({ mentions, last, begun }) : ''
  if (next !== (texts[at] ?? '')) workspaceStore.getState().setDraft(at, next)
}

const draftIn = (texts: Texts, key: string): RoamDraft => {
  const text = texts[key] ?? ''
  const { mentions } = besideIn(texts, key)
  return text || mentions.length ? { text, mentions } : EMPTY_DRAFT
}

/** Followed where it is read in a memo or in JSX. */
export const watchDraft = (key: string): RoamDraft => draftIn(workspaceStore.getState().drafts, key)
/** As last written, also in this turn. */
export const readDraft = (key: string): RoamDraft => draftIn(workspaceStore.snapshot().drafts, key)

export function writeDraft(key: string, { text, mentions }: RoamDraft): void {
  if (text !== (workspaceStore.snapshot().drafts[key] ?? ''))
    workspaceStore.getState().setDraft(key, text)
  writeBeside(key, { mentions })
}

/** What a message field keeps of a send without an answer: also after a restart, sending the same
 * words again is the same message. */
export const keptUnanswered = (key: string): RoamUnanswered => ({
  get last() {
    return besideIn(workspaceStore.snapshot().drafts, key).last
  },
  set last(last) {
    writeBeside(key, { last })
  },
})

/** The first message of a new conversation that was sent and may have arrived. For a component as it
 * starts, where a store can be read but not asked for what this turn still writes. */
export const watchBegun = (key: string): Readonly<{ begun: RoamBegun; last: Sent }> | undefined => {
  const { begun, last } = besideIn(workspaceStore.getState().drafts, key)
  return begun && last && { begun, last }
}
export const writeBegun = (key: string, begun: RoamBegun | undefined): void =>
  writeBeside(key, { begun })
