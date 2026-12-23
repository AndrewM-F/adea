// Open the existing platform keychain for the one native Roam sign-in slot.
// This is a backend composition factory; the verified host owner supplies
// currentHost, eligibility and the actual same-connection native verifier.
import { createPlatformKeychainPort } from '../desktop-auth-store'
import {
  ACTIVE_DESKTOP_PROFILE,
  desktopDataDir,
  isolatedCredentialServiceName,
} from '../desktop-profile'
import type { DesktopIdentityAuthority, Scope } from '../dev-runtime/channel/identity'
import {
  createRoamIdentityBinding,
  ROAM_NATIVE_SIGN_IN_ACCOUNT,
  type LocalRoamHostBinding,
} from './roam-identity-binding'
import { createRoamHandoffFence } from './roam-identity-fence'

export const ROAM_NATIVE_SIGN_IN_SERVICE = isolatedCredentialServiceName(
  'com.adea.desktop',
  ACTIVE_DESKTOP_PROFILE
)

type BindingOptions = Omit<Parameters<typeof createRoamIdentityBinding>[0], 'keychain' | 'fence'>
const openProfileFence = () => createRoamHandoffFence(desktopDataDir())

/** No file fallback or shared-auth-store cache; only the dedicated account is declared. */
export async function openPlatformRoamIdentityBinding(
  options: BindingOptions,
  openKeychain: typeof createPlatformKeychainPort = createPlatformKeychainPort,
  openFence: typeof openProfileFence = openProfileFence
): Promise<ReturnType<typeof createRoamIdentityBinding> | undefined> {
  try {
    const keychain = await openKeychain({
      service: ROAM_NATIVE_SIGN_IN_SERVICE,
      accounts: [ROAM_NATIVE_SIGN_IN_ACCOUNT],
    })
    if (keychain.problem !== null) return undefined
    return createRoamIdentityBinding({ ...options, keychain, fence: openFence() })
  } catch {
    return undefined
  }
}

type LocalScopeAuthority = Pick<
  DesktopIdentityAuthority,
  'assertCommandScope' | 'assertLocalNodeEligible' | 'onBindingChanged'
>

/** @public Compose a selected, verified local Roam launch with the existing desktop authority.
 * The launch owner supplies its actual instance/generation/port and scope; the renderer may
 * supply none of these. Both accountless and membership-verified local scope use the existing
 * local-node gate. Paired cloud bindings require a different, explicit authority path.
 * The composition cannot mint product authority or start/choose a host. Its owner disposes it
 * when replaced, and performs native sign-out separately from clearing the stored credential.
 */
export async function openSelectedLocalRoamIdentityBinding(
  options: Omit<BindingOptions, 'ensureEligible'> & { identity: LocalScopeAuthority },
  openKeychain: typeof createPlatformKeychainPort = createPlatformKeychainPort,
  openFence: typeof openProfileFence = openProfileFence
) {
  const { identity, currentHost, refreshHost, verifyNative } = options
  let closed = false
  let binding: Awaited<ReturnType<typeof openPlatformRoamIdentityBinding>>
  const unsubscribe = identity.onBindingChanged(() => {
    binding?.invalidate()
  })
  const dispose = () => {
    if (closed) return
    closed = true
    binding?.invalidate()
    unsubscribe()
  }
  const assertEligible = (scope: Scope) => {
    if (closed) throw new Error('local Roam identity binding disposed')
    identity.assertCommandScope(scope)
    identity.assertLocalNodeEligible()
  }
  binding = await openPlatformRoamIdentityBinding(
    {
      currentHost: () => {
        if (closed) return undefined
        try {
          const host = currentHost()
          if (!host) return undefined
          assertEligible(host.scope)
          // Copy the selected scope instead of retaining a mutable reference to
          // product-owned state across an awaited native read.
          return { ...host, scope: { ...host.scope } }
        } catch {
          return undefined
        }
      },
      ...(refreshHost ? { refreshHost } : {}),
      ensureEligible: async (scope) => assertEligible(scope),
      verifyNative,
    },
    openKeychain,
    openFence
  )
  if (!binding) {
    dispose()
    return undefined
  }
  const selected = binding
  return {
    bind: selected.bind,
    read: selected.read,
    clear: async () => !closed && (await selected.clear()),
    dispose,
  }
}

/** @public Backend handoff for the verified local host owner. The owner must
 * freshly observe its selected instance via the supported release contract.
 * No instance discovery, process management, native transport or renderer
 * credential handoff is supplied by this identity adapter.
 */
export function openOwnedLocalRoamIdentityBinding(
  options: Readonly<{
    host: Readonly<{
      currentHost(): LocalRoamHostBinding | undefined
      refresh(): Promise<LocalRoamHostBinding | undefined>
    }>
    identity: LocalScopeAuthority
    verifyNative: BindingOptions['verifyNative']
  }>,
  openKeychain: typeof createPlatformKeychainPort = createPlatformKeychainPort,
  openFence: typeof openProfileFence = openProfileFence
) {
  return openSelectedLocalRoamIdentityBinding(
    {
      currentHost: () => options.host.currentHost(),
      refreshHost: () => options.host.refresh(),
      identity: options.identity,
      verifyNative: options.verifyNative,
    },
    openKeychain,
    openFence
  )
}
