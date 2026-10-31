// Source-only acceptance composition. This is deliberately outside the shell
// entry and has no environment or production activation path. It cannot start
// an app: the pinned native runtime has no verified isolation acknowledgement.
import { createCommandSurface } from '../shell/src/commands'
import type { DesktopAuthKeychainPort } from '../shell/src/desktop-auth-store'
import type { VaultKeyStore } from '../shell/src/dev-runtime/vault'

export type AcceptancePorts = Readonly<{
  authKeychain: DesktopAuthKeychainPort
  vault: VaultKeyStore
}>

/** Compose source tests with explicit ports; never resolve system credentials. */
export function composeAcceptanceFixture(dataDir: string, ports: AcceptancePorts) {
  if (!ports?.authKeychain || !ports.vault) {
    throw new Error('acceptance requires explicit credential ports')
  }
  return {
    invoke: createCommandSurface(dataDir, { authKeychain: ports.authKeychain }),
    vault: ports.vault,
  }
}

/** The current native binary cannot acknowledge either required capability. */
export function requireNativeAcceptanceCapability(): never {
  throw new Error('native acceptance isolation capability is unavailable')
}
