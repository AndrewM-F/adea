// This machine's harness sessions (Claude Code, Codex, OpenCode and other ACP harnesses) as the
// Dev runtime records them, read for the sync log's `sessions` namespace. The Dev runtime's own
// event log is the source, read in the same process; every event passes the transcript projection
// Dev's history reader applies (private bodies withheld, secrets and home paths redacted) before
// the publisher's own drop rules and the seal.
//
// Only runs in the synced workspace are read, so another workspace's sessions never join its log.
import type { HarnessRun, RuntimeEvent } from '../../../../../../packages/types/src/dev-runtime'
import { transcriptEvent } from '../../dev-runtime/harness/transcript-content'
import { segmentStamp, type PiSyncSession, type PiSyncSessionSource } from './publish'

/** Events read per page; the Dev runtime's log caps a read at 500. */
const PAGE = 256

/** The part of the Dev runtime's harness registration the source reads. */
export type HarnessSessionAccess = Readonly<{
  history: Readonly<{ list(): readonly HarnessRun[] }>
  events: Readonly<{
    read(
      runtimeSessionId: string,
      options?: { fromSequence?: string; limit?: number; generation?: number }
    ): RuntimeEvent[]
  }>
}>

const SETTLED = new Set<HarnessRun['state']>(['completed', 'failed', 'cancelled'])
const KEY = /^harness:(.+):(\d+)$/

/** A folder name part with nothing a path would split on. */
const label = (text: string) =>
  [...text]
    .map((char) => (char === '/' || char.charCodeAt(0) < 32 ? ' ' : char))
    .join('')
    .trim() || 'Harness'

export function harnessSyncSessions(
  input: Readonly<{
    /** The Adea workspace the synced folder serves. */
    workspaceId: string
    /** The Dev runtime's harness registration, while one is composed. */
    harness: () => HarnessSessionAccess | undefined
  }>
): PiSyncSessionSource {
  return {
    async sessions() {
      const harness = input.harness()
      if (!harness) throw new Error('SYNC_HARNESS_UNAVAILABLE')
      // One session per runtime session and generation: a resumed generation restarts its seqs.
      const groups = new Map<string, HarnessRun[]>()
      for (const run of harness.history.list()) {
        if (run.scope.workspaceId !== input.workspaceId) continue
        const key = `harness:${run.runtimeSessionId}:${run.generation}`
        const group = groups.get(key)
        if (group) group.push(run)
        else groups.set(key, [run])
      }
      const sessions: PiSyncSession[] = []
      for (const [key, runs] of groups) {
        const first = runs.toSorted((left, right) =>
          (left.startedAt ?? '').localeCompare(right.startedAt ?? '')
        )[0]!
        const name = label(first.agentProfile.displayName)
        const startedAt = runs
          .map((run) => run.startedAt)
          .filter((at): at is string => typeof at === 'string' && Number.isFinite(Date.parse(at)))
          .toSorted()[0]
        sessions.push(
          Object.freeze({
            key,
            folder: `${name}${startedAt ? ` ${segmentStamp(startedAt)}` : ''} ${first.runtimeSessionId.slice(-6)}`,
            header: Object.freeze({
              runtimeSessionId: first.runtimeSessionId,
              generation: first.generation,
              harness: name,
              ...(first.modelId ? { modelId: first.modelId } : {}),
              ...(startedAt ? { startedAt } : {}),
            }),
            settled: runs.every((run) => SETTLED.has(run.state)),
          })
        )
      }
      return sessions
    },
    async events(key, afterSeq) {
      const harness = input.harness()
      if (!harness) throw new Error('SYNC_HARNESS_UNAVAILABLE')
      const match = KEY.exec(key)
      if (!match) throw new Error('SYNC_SESSION_UNKNOWN')
      const events = harness.events.read(match[1]!, {
        fromSequence: String(afterSeq + 1),
        limit: PAGE,
        generation: Number(match[2]),
      })
      return { events: events.map(transcriptEvent), complete: events.length < PAGE }
    },
  }
}
