// Only the separate acceptance entry imports this module. It never consults
// environment variables to replace the production shell's credential stores.
import { createMemoryKeychainPort } from '../desktop-auth-store'
import { createUnavailableVaultKeyStore } from '../bun/boot-credential-store'

export function createAcceptancePorts() {
  return Object.freeze({
    authKeychain: createMemoryKeychainPort(),
    vault: createUnavailableVaultKeyStore(),
  })
}
