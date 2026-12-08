import type { DevErrorCode } from '@adea-ai/types/dev-runtime'

/**
 * User-safe copy keyed by the typed error code; host-provided messages stay internal. `machine` is
 * the name the person gave the machine the terminal runs on, when it runs on one.
 */
export function terminalConnectionErrorMessage(code: DevErrorCode, machine?: string): string {
  switch (code) {
    case 'stale_generation':
      return 'Terminal restarted. Queued input was dropped.'
    case 'delivery_ambiguous':
      return 'Input may have been sent. Check before resending.'
    case 'permission_denied':
      return 'Terminal access was denied.'
    case 'runtime_node_unavailable':
      return 'The terminal runtime is unavailable.'
    // The terminal's machine is offline (adea#341): the pane reconnects when it is back.
    case 'remote_unavailable':
      return `${machine ?? 'The machine'} can't be reached. Reconnect it in Your machines.`
    default:
      return 'The terminal connection encountered an error.'
  }
}
