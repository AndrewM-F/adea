// Open the existing platform keychain for the one native Roam sign-in slot.
// This is a backend composition factory; the verified host owner supplies
// currentHost, eligibility and the actual same-connection native verifier.
import { createPlatformKeychainPort } from '../desktop-auth-store'
import { ACTIVE_DESKTOP_PROFILE, isolatedCredentialServiceName } from '../desktop-profile'
import { createRoamIdentityBinding, ROAM_NATIVE_SIGN_IN_ACCOUNT } from './roam-identity-binding'

export const ROAM_NATIVE_SIGN_IN_SERVICE = isolatedCredentialServiceName(
  'com.adea.desktop',
  ACTIVE_DESKTOP_PROFILE
)

type BindingOptions = Omit<Parameters<typeof createRoamIdentityBinding>[0], 'keychain'>

/** No file fallback or shared-auth-store cache; only the dedicated account is declared. */
export async function openPlatformRoamIdentityBinding(
  options: BindingOptions,
  openKeychain: typeof createPlatformKeychainPort = createPlatformKeychainPort
): Promise<ReturnType<typeof createRoamIdentityBinding> | undefined> {
  try {
    const keychain = await openKeychain({
      service: ROAM_NATIVE_SIGN_IN_SERVICE,
      accounts: [ROAM_NATIVE_SIGN_IN_ACCOUNT],
    })
    if (keychain.problem !== null) return undefined
    return createRoamIdentityBinding({ ...options, keychain })
  } catch {
    return undefined
  }
}
