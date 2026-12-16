/*
 * Reads the agent evidence for line attribution (#405) from the sessions bound
 * to the worktree, through the authorized `dev.session.history` read the chat
 * transcript already uses: newest pages first, bounded per session and in
 * sessions, and only the authoritative `files.changed` facts are kept. A
 * session whose history cannot be read contributes nothing (its lines stay
 * unknown); the read never reaches another worktree's sessions.
 */
import type { Scope } from '@adea-ai/types/dev-runtime'

import { readRuntimeEventHistory } from '../chat/model/history'
import type { DevRuntimeService } from '../platform'
import { evidenceFromEvents, type AgentEvidence } from './attribution-model'

/** Sessions read per worktree, pages per session, and events per page. */
export const ATTRIBUTION_SESSIONS_MAX = 8
export const ATTRIBUTION_PAGES_MAX = 4
const PAGE_LIMIT = 500

export type AgentEvidenceRead = Readonly<{
  evidence: readonly AgentEvidence[]
  /** A session was skipped, failed, or had older history than was read. */
  partial: boolean
}>

export async function loadAgentEvidence(input: {
  service: DevRuntimeService
  scope: Scope
  sessions: readonly Readonly<{ runtimeSessionId: string; generation: number }>[]
}): Promise<AgentEvidenceRead> {
  const sessions = input.sessions.slice(0, ATTRIBUTION_SESSIONS_MAX)
  let partial = input.sessions.length > sessions.length
  const reads = await Promise.all(
    sessions.map(async (session) => {
      const evidence: AgentEvidence[] = []
      let cursor: string | undefined
      try {
        for (let page = 0; page < ATTRIBUTION_PAGES_MAX; page += 1) {
          const history = await readRuntimeEventHistory({
            service: input.service,
            scope: input.scope,
            runtimeSessionId: session.runtimeSessionId,
            generation: session.generation,
            limit: PAGE_LIMIT,
            ...(cursor ? { cursor } : {}),
          })
          evidence.push(...evidenceFromEvents(history.items))
          cursor = history.nextCursor
          if (!cursor) break
        }
        if (cursor) partial = true
      } catch {
        partial = true
      }
      return evidence
    })
  )
  return { evidence: reads.flat(), partial }
}
