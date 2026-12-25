import type { DevError } from '../../../../../packages/types/src/dev-runtime'

export function devError(code: DevError['code'], message: string, retryable = false): DevError {
  return { code, retryable, message }
}

/** A plan that reported blockers never commits, whoever asks: a client that skips the check must
 *  not reach the write. */
export function refuseBlocked(blockers: readonly DevError[]): void {
  const first = blockers[0]
  if (first) throw devError(first.code, blockers.map((blocker) => blocker.message).join('; '))
}
