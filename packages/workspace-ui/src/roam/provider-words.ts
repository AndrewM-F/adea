import { RoamError } from '@adea-ai/types/roam/core'

import { roamErrorText } from './setup-state'

/** Why a provider was not connected or changed, in words. Roam's own text is never shown. */
export function roamProviderErrorText(error: unknown): string {
  if (!(error instanceof RoamError)) return 'Try again.'
  switch (error.reason) {
    case 'exists':
      return 'It is connected already. Replace its key instead.'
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
