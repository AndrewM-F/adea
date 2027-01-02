import { RoamError } from '@adea-ai/types/roam/core'
import type { RoamProvider, RoamVaultProblem } from '@adea-ai/types/roam/providers'
import type { StatusTone } from '@adea-ai/ui/components/ui/status-chip'

import { roamErrorText } from './setup-state'

export const VAULT_PROBLEM = 'Saved keys can’t be read'

/** How a provider is doing, as its status chip says it. */
export function providerState(provider: RoamProvider): { tone: StatusTone; label: string } {
  if (provider.unreadable) return { tone: 'warning', label: 'Can’t be read' }
  if (provider.signInAgain && provider.method === 'oauth')
    return { tone: 'warning', label: 'Sign in again' }
  if (provider.signInAgain || !provider.set) return { tone: 'warning', label: 'Needs a key' }
  return { tone: 'success', label: provider.method === 'oauth' ? 'Signed in' : 'Connected' }
}

/** Whether agents can answer with one of these now. */
export const hasUsableKey = (providers: readonly RoamProvider[]) =>
  providers.some((each) => each.set && !each.signInAgain && !each.unreadable)

/** What to put back, and where. Starting over isn't offered: it would lose every saved key. */
export function vaultProblemText({ problem, file }: RoamVaultProblem): string {
  const where = file ?? 'the folder with “secrets-key” in its name, beside Pi Roam’s own folder'
  return problem === 'missing'
    ? `Pi Roam’s key file is missing on the computer it runs on. Put it back from a backup: ${where}. Your keys and sign-ins then work again. Until then, no new key can be saved.`
    : `Pi Roam can’t use its key file on the computer it runs on. Let only your own account open the file and its folder, or put it back from a backup: ${where}. Until then, no new key can be saved.`
}

/** Why a provider was not connected or changed, in words. Roam's own text is never shown. */
export function roamProviderErrorText(error: unknown): string {
  if (!(error instanceof RoamError)) return 'Try again.'
  switch (error.reason) {
    case 'exists':
      return 'It is connected already. Replace its key instead.'
    case 'pi.secrets.key-missing':
      return 'Pi Roam’s key file is missing, so no key can be saved. Settings, under Providers for Pi Roam, says what to put back.'
    case 'pi.secrets.access-denied':
      return 'Pi Roam can’t use its key file, so no key can be saved. Settings, under Providers for Pi Roam, says what to change.'
    case 'more_than_key':
      return 'This provider needs more than a key, so it can’t be connected here yet.'
    case 'config_file':
      return 'A config file on this computer manages it. Change it there.'
    case 'own_account_needed':
      return 'Only chats you pay for yourself can use your own keys.'
    case 'this_computer_only':
      return 'Keys can only be changed in ADEA on the computer that holds them.'
    case 'not_offered':
      return 'This provider takes an API key only.'
    case 'cancelled':
      return 'The sign-in was stopped.'
    case 'expired':
    case 'codeRanOut':
      return 'The sign-in took too long. Start again.'
    case 'portTaken':
      return 'Another app is using the address this sign-in needs. Close it and try again.'
    case 'sign_in_address':
      return 'The provider sent an address that isn’t secure, so it was not opened.'
    default:
      return error.code === 'refused' ? 'The provider did not accept it.' : roamErrorText(error)
  }
}
