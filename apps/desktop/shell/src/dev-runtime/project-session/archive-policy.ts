// What a closed session leaves behind (Andrew, Dec 4: "Be strict on what we save"). A session is
// worth an archive entry only once an agent was prompted in it: a person's message in Chat, or a
// line typed to an agent running in one of its terminals. A plain shell, a tab opened and closed,
// a harness launched and never prompted: closing deletes them outright, and an archived one is
// cleared when the archive list loads.
//
// The record is `RuntimeSession.hasActivity`: created `false`, set `true` once and never back
// (project-session/register.ts `markSessionActive`). The harness sets it on a delivered user prompt
// and on an agent turn (a reply follows a prompt); the terminal path sets it here, by terminal.
// A session whose record says nothing (`undefined`, from a host before activity was tracked) is
// kept: deleting is only ever chosen on an explicit `false`.
import type {
  HarnessRun,
  HarnessRunState,
  RuntimeSession,
} from '../../../../../../packages/types/src/dev-runtime'

/** Run states after which nothing runs in the terminal any more (harness/status.ts). */
const ENDED: readonly HarnessRunState[] = ['completed', 'failed', 'cancelled', 'disconnected']

/**
 * Whether a line submitted in `terminalId` went to an agent: a harness run of this session is
 * live in that terminal. Lines typed in a plain shell, or after the agent there ended, are not.
 */
export function terminalHostsAgent(
  runs: readonly Pick<HarnessRun, 'runtimeSessionId' | 'terminalId' | 'state'>[],
  runtimeSessionId: string,
  terminalId: string
): boolean {
  return runs.some(
    (run) =>
      run.runtimeSessionId === runtimeSessionId &&
      run.terminalId === terminalId &&
      !ENDED.includes(run.state)
  )
}

/**
 * Whether a session holds an agent prompt, or may (an older record): worth an archive entry. A
 * Sandbox or Worktree session always is: its sandbox or worktree outlives the archive with its
 * files, and the archived record is the only way back to it (adea#336 Q18: an empty sandbox
 * session was archived, then deleted with its sandbox; Q32: a closed Worktree session's record
 * went while its dirty worktree stayed, with no session left to reach it from).
 */
export function worthArchiving(
  session: Pick<RuntimeSession, 'hasActivity' | 'executionMode'>
): boolean {
  return (
    session.executionMode === 'sandbox' ||
    session.executionMode === 'worktree' ||
    session.hasActivity !== false
  )
}
