// The subscriptions a person signs in to with a harness's own CLI, as Settings › Providers shows them.
import type { ConnectableHarness } from '@adea-ai/types/dev-runtime'
import { SIGN_IN_PROVIDERS, type SignInProvider } from '@adea-ai/types/model-providers'

export type SignInRow = Readonly<{
  provider: SignInProvider
  /** What the row says and offers. */
  state: 'signed_in' | 'sign_in' | 'expired' | 'not_installed'
}>

/** One row per subscription sign-in, from the harnesses discovery found on this machine. */
export function signInRows(harnesses: readonly ConnectableHarness[] | undefined): SignInRow[] {
  return SIGN_IN_PROVIDERS.map((provider) => {
    const harness = harnesses?.find((entry) => entry.harnessId === provider.harnessId)
    if (!harness) return { provider, state: 'not_installed' }
    if (harness.auth === 'ready') return { provider, state: 'signed_in' }
    if (harness.auth === 'expired') return { provider, state: 'expired' }
    return { provider, state: 'sign_in' }
  })
}

export function signInStatusText(row: SignInRow): string {
  switch (row.state) {
    case 'signed_in':
      return 'Signed in'
    case 'expired':
      return 'Sign-in expired'
    case 'not_installed':
      return row.provider.harnessId === 'claude-code'
        ? 'Install Claude Code to sign in'
        : 'Install Codex to sign in'
    default:
      return 'Not signed in'
  }
}
