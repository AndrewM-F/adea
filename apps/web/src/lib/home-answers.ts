/*
 * The Needs you items answered from Home or the notifications. An answered item leaves the list at
 * once and stays off it: the reads behind the list overlap the answer (Home's sessions are shown
 * again when the forges answer, seconds later), and one that began before it still names the item.
 * Hiding by id, rather than taking the item out of its list and putting it back, also means a
 * failed answer brings back that one item, once, and nothing that was answered meanwhile.
 */
import { createMemo, createSignal, type Accessor } from 'solid-js'

export function createHomeAnswers(): Readonly<{
  /** The ids answered here: every one names a single request, so none is ever asked again. */
  answered: Accessor<ReadonlySet<string>>
  /**
   * Hides the item while its answer is on its way; a failed answer shows it again, unless
   * `onFailed` answers `over`: the refusal said the request itself is gone.
   */
  send(itemId: string, answer: Promise<unknown>, onFailed: (error: unknown) => unknown): void
}> {
  const [answered, setAnswered] = createSignal<ReadonlySet<string>>(new Set<string>())
  return {
    answered,
    send(itemId, answer, onFailed) {
      setAnswered((ids) => new Set([...ids, itemId]))
      answer.catch(async (error: unknown) => {
        if ((await onFailed(error)) !== 'over')
          setAnswered((ids) => new Set([...ids].filter((id) => id !== itemId)))
      })
    },
  }
}

/** The refusals that say an agent's request itself is gone: answered, expired or its run ended. */
const HARNESS_REQUEST_OVER: ReadonlySet<unknown> = new Set([
  'already_completed',
  'not_found',
  'stale_generation',
  'identity_mismatch',
])

/** `send`'s `onFailed` for an agent's request: says why, and whether it still waits. */
export function harnessAnswerFailed(
  error: unknown,
  notify: (message: string) => void
): 'over' | undefined {
  const code = error instanceof Error && 'code' in error ? error.code : undefined
  const over = HARNESS_REQUEST_OVER.has(code)
  notify(over ? 'This request is no longer waiting.' : 'Your answer could not be sent. Try again.')
  return over ? 'over' : undefined
}

/**
 * When the person last opened Home or the notifications. What waits is read again then, since it may
 * have been answered in its conversation since the last poll; closing either reads nothing.
 */
export function createOpenedAt(
  home: Accessor<boolean>,
  notifications: Accessor<boolean>,
  now: () => number = Date.now
): Accessor<number> {
  // Home's own address changes while it stays open: only opening counts.
  const homeOpen = createMemo(home)
  return createMemo<number>((last = 0) => (homeOpen() || notifications() ? now() : last))
}
