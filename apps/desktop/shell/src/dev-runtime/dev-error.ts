import type { DevError } from '../../../../../packages/types/src/dev-runtime'

export function devError(code: DevError['code'], message: string, retryable = false): DevError {
  return { code, retryable, message }
}
