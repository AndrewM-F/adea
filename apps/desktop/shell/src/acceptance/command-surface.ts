// This surface belongs only to the generated acceptance Worker. All commands
// are refused except the inert version read; new production commands are not
// admitted implicitly. In particular, update status itself starts a check.
import type { BridgeResult } from '../commands'

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<BridgeResult>

export function createAcceptanceInvoke(delegate: Invoke): Invoke {
  return async (cmd, args) => {
    if (cmd !== 'adea_app_version') {
      return { ok: false, error: 'command unavailable in installed acceptance' }
    }
    return delegate(cmd, args)
  }
}

// Dev Runtime uses a separate signed command/stream channel, not the legacy
// invoke surface. Both admission and the final provider fence refuse it.
export function acceptanceDevCommandAllowed(_command: unknown): boolean {
  return false
}
