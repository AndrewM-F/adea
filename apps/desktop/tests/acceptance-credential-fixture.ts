// Disposable source-test composition only. This file is not imported by the
// packaged shell and provides no environment switch for production startup.
import { createUnavailableVaultKeyStore } from '../shell/src/bun/boot-credential-store'
import { createMemoryKeychainPort } from '../shell/src/desktop-auth-store'

export function createAcceptanceCredentialFixture() {
  return {
    vault: createUnavailableVaultKeyStore('acceptance fixture has no vault'),
    authKeychain: createMemoryKeychainPort(),
  }
}
