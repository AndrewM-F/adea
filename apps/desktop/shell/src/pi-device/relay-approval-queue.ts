// The main machine's open questions about members' sessions. The keyring loop asks one at a time
// and waits; the app window lists what is waiting and answers it, so the person decides in the app
// beside both fingerprints instead of in a native box.
import type { RelaySessionApprovalPrompt } from './relay-keyring'

/** How long a question waits before it is declined; the session asks again on its own. */
export const RELAY_APPROVAL_TIMEOUT_MS = 10 * 60_000

export function createRelayApprovalQueue(options: Readonly<{ timeoutMs?: number }> = {}) {
  const waiting = new Map<
    string,
    { prompt: RelaySessionApprovalPrompt; settle: (approved: boolean) => void }
  >()
  const settle = (requestId: string, approved: boolean) => {
    const entry = waiting.get(requestId)
    if (!entry) return false
    waiting.delete(requestId)
    entry.settle(approved)
    return true
  }
  return {
    /** Asks the person and resolves with their answer; no answer in time is a decline. */
    confirm(prompt: RelaySessionApprovalPrompt): Promise<boolean> {
      // A request asked again replaces its earlier question, which is declined.
      settle(prompt.requestId, false)
      return new Promise<boolean>((resolve) => {
        const timer = setTimeout(
          () => settle(prompt.requestId, false),
          options.timeoutMs ?? RELAY_APPROVAL_TIMEOUT_MS
        )
        waiting.set(prompt.requestId, {
          prompt: Object.freeze({ ...prompt }),
          settle: (approved) => {
            clearTimeout(timer)
            resolve(approved)
          },
        })
      })
    },
    /** The requests waiting now, oldest first. */
    list(): readonly RelaySessionApprovalPrompt[] {
      return [...waiting.values()].map((entry) => entry.prompt)
    },
    /** Answers one waiting request; false when it is no longer waiting. */
    answer(requestId: string, approved: boolean): boolean {
      return settle(requestId, approved)
    },
  }
}
