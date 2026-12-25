// This machine's Pi Roam chats, read for the sync log's `sessions` namespace, so a chat stays readable
// on the person's other devices as before Roam. Sealed like every session history; Roam's own store
// and backup are never sent.
import type { RuntimeEvent } from '../../../../../../packages/types/src/dev-runtime'
import { transcriptEvent } from '../../dev-runtime/harness/transcript-content'
import { roamSaid, type RoamExcerpt, type RoamHistoryAccess } from '../roam-history'
import { segmentStamp, type PiSyncSession, type PiSyncSessionSource } from './publish'

const PREFIX = 'roam:'

export function roamSyncSessions(
  input: Readonly<{
    /** The Adea workspace the synced folder serves. */
    workspaceId: string
    roam: () => RoamHistoryAccess | undefined
  }>
): PiSyncSessionSource {
  return {
    async sessions() {
      return ((await input.roam()?.chats(input.workspaceId)) ?? []).map((chat): PiSyncSession =>
        Object.freeze({
          key: `${PREFIX}${chat.id}`,
          folder: `Octy chat ${segmentStamp(chat.createdAt)} ${chat.id.slice(-6)}`,
          header: Object.freeze({
            runtimeSessionId: chat.id,
            title: chat.title,
            startedAt: chat.createdAt,
          }),
          // A chat can always go on, so its history never closes.
          settled: false,
        })
      )
    },
    async events(key, afterSeq) {
      if (!key.startsWith(PREFIX)) throw new Error('SYNC_SESSION_UNKNOWN')
      const roam = input.roam()
      if (!roam) throw new Error('SYNC_ROAM_UNAVAILABLE')
      const chatId = key.slice(PREFIX.length)
      const { said, more } = await roamSaid(roam, chatId, afterSeq)
      return { events: said.map((excerpt) => eventOf(chatId, excerpt)), complete: !more }
    },
  }
}

function eventOf(chatId: string, excerpt: RoamExcerpt): RuntimeEvent {
  const at = new Date(excerpt.at ?? 0).toISOString()
  return transcriptEvent({
    schemaVersion: 1,
    eventId: `${chatId}:${excerpt.entry}`,
    runtimeSessionId: chatId,
    generation: 1,
    seq: String(excerpt.entry),
    occurredAt: at,
    receivedAt: at,
    source: 'native',
    sourceEventId: String(excerpt.entry),
    confidence: 'authoritative',
    classification: 'workspace_private',
    kind: excerpt.role === 'user' ? 'turn.user_input' : 'turn.assistant_message',
    payload: { text: excerpt.text },
  } as RuntimeEvent)
}
