// GitButler mode for a harness running in its own terminal (Agent TUI), #344 Q06.
//
// A prompt typed into the TUI never passes through the structured lane `withGitButlerSessions`
// wraps (driver.ts). The harness's own session log does carry it, though: the host follows that
// log for Chat UI (harness/native-transcript.ts) and gets the person's message, every tool call
// with its arguments, and the turn's end, as ACP-shaped items. Those drive the same coordinator
// the structured lane drives:
// - the person's message creates the session's GitButler branch (once) and starts a turn;
// - tool calls claim the paths they write, and the turn's `prompt_response` commits them.
// The "stay on your branch" rule cannot be prefixed here (ADEA never rewrites what the person types
// into a TUI); GitButler assigns the files by path, so the branch is right without it.
import type { NativeTranscriptItem } from '../dev-runtime/harness/native-transcript'
import type { GitButlerHost } from './host'
import { isPlainFolder } from './session-branches'

export type GitButlerTerminalTurnsInput = Readonly<{
  host: Pick<GitButlerHost, 'gitButlerMode' | 'sessions'>
  /** The session's title, when it has one. */
  sessionTitle?: (runtimeSessionId: string) => string | undefined
  onOutcome?: (runtimeSessionId: string, outcome: unknown) => void
}>

export type GitButlerTerminalTurns = Readonly<{
  /**
   * One item a terminal harness's session log says, for a session whose checkout is `repoRoot`.
   * Items of one session are applied in order; the returned promise settles once this one is.
   */
  observe(
    input: Readonly<{
      sessionId: string
      repoRoot: string
      item: NativeTranscriptItem
    }>
  ): Promise<void>
}>

const firstWords = (text: string) => text.trim().split(/\s+/).slice(0, 6).join(' ')

export function createGitButlerTerminalTurns(
  input: GitButlerTerminalTurnsInput
): GitButlerTerminalTurns {
  // One chain per session: a log flush hands over the prompt and its first tool calls together, and
  // a call observed before its branch exists would lose its claim.
  const chains = new Map<string, Promise<void>>()

  async function apply(sessionId: string, repoRoot: string, item: NativeTranscriptItem) {
    const sessions = input.host.sessions
    if (item.kind === 'user') {
      if (!input.host.gitButlerMode() || isPlainFolder(repoRoot)) return
      const title = input.sessionTitle?.(sessionId)?.trim() || firstWords(item.text)
      await sessions.begin({ sessionId, repoRoot, title })
      await sessions.turnStarted(sessionId, { late: true })
      return
    }
    // Reasoning and model/effort readings change no files, so GitButler has nothing to observe.
    if (item.kind !== 'update') return
    // Updates count only for a session whose branch a typed prompt (or a chat prompt) made.
    const record = sessions.branchOf(sessionId)
    if (!record || record.repoRoot !== repoRoot) return
    const outcome = await sessions.observe(sessionId, item.update)
    if (outcome) input.onOutcome?.(sessionId, outcome)
  }

  return {
    observe({ sessionId, repoRoot, item }) {
      const next = (chains.get(sessionId) ?? Promise.resolve())
        .then(() => apply(sessionId, repoRoot, item))
        .catch((error: unknown) => {
          // GitButler trouble never stops the harness; the work stays uncommitted for the person.
          input.onOutcome?.(sessionId, {
            kind: 'failed',
            message: String(error),
          })
        })
      chains.set(sessionId, next)
      return next
    },
  }
}
