// The main machine's open approval questions (members' sessions today, more request kinds later).
// The keyring loop asks one at a time and waits; the app window lists what is waiting and answers
// it, so the person decides in the app beside both fingerprints instead of in a native box.
import type { RelayApprovalDecision, RelaySessionApprovalPrompt } from './relay-keyring'

/** Any request the queue can hold; each kind carries its own fields beside `requestId`. */
export type RelayApprovalPrompt = Readonly<{ requestId: string }>

/** How long a question waits before it is declined; the session asks again on its own. */
export const RELAY_APPROVAL_TIMEOUT_MS = 10 * 60_000

export function createRelayApprovalQueue<
  Prompt extends RelayApprovalPrompt = RelaySessionApprovalPrompt,
>(options: Readonly<{ timeoutMs?: number }> = {}) {
  const waiting = new Map<
    string,
    { prompt: Prompt; settle: (decision: RelayApprovalDecision) => void }
  >()
  const settle = (requestId: string, decision: RelayApprovalDecision) => {
    const entry = waiting.get(requestId)
    if (!entry) return false
    waiting.delete(requestId)
    entry.settle(decision)
    return true
  }
  return {
    /**
     * Asks the person and resolves with their answer; no answer in time is a decline. `withdrawn`
     * takes the question back: it was answered elsewhere, or whoever asked it stopped.
     */
    confirm(prompt: Prompt, withdrawn?: AbortSignal): Promise<RelayApprovalDecision> {
      if (withdrawn?.aborted) return Promise.resolve(false)
      // A request asked again replaces its earlier question, which is declined.
      settle(prompt.requestId, false)
      return new Promise<RelayApprovalDecision>((resolve) => {
        const timer = setTimeout(
          () => settle(prompt.requestId, false),
          options.timeoutMs ?? RELAY_APPROVAL_TIMEOUT_MS
        )
        // Settling removes the listener, so this never ends a later question by the same id.
        const withdraw = () => settle(prompt.requestId, false)
        withdrawn?.addEventListener('abort', withdraw, { once: true })
        waiting.set(prompt.requestId, {
          prompt: Object.freeze({ ...prompt }),
          settle: (approved) => {
            clearTimeout(timer)
            withdrawn?.removeEventListener('abort', withdraw)
            resolve(approved)
          },
        })
      })
    },
    /** The requests waiting now, oldest first. */
    list(): readonly Prompt[] {
      return [...waiting.values()].map((entry) => entry.prompt)
    },
    /** Answers one waiting request; false when it is no longer waiting. */
    answer(requestId: string, approved: boolean): boolean {
      return settle(requestId, approved ? true : 'denied')
    },
  }
}
