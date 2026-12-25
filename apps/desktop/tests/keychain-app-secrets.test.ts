// On macOS an installed app's token goes to the Keychain through the boot's credential store, which
// must take text of any length for it, while every key keeps its fixed size.
import { expect, test } from 'bun:test'

import { resolveBootCredentialStore } from '../shell/src/bun/boot-credential-store'
import { VAULT_KEY_SERVICE } from '../shell/src/dev-runtime/vault'

const SERVICE = 'com.adea.desktop.app-secrets'

test("the Keychain keeps an app's token of any length, and only a real key as the vault's", async () => {
  const items = new Map<string, string>()
  const { store } = await resolveBootCredentialStore({
    namedSecretServices: [SERVICE],
    // No Bun.secrets, as on macOS.
    runtimeVersion: '1.0.0',
    runSecurity: (args) => {
      const item = args.slice(args.indexOf('-s'), args.indexOf('-a') + 2).join(' ')
      if (args[0] === 'add-generic-password') items.set(item, args.at(-1)!)
      return Buffer.from(`${items.get(item) ?? ''}\n`)
    },
  })
  const token = Buffer.from('a token, any length é')
  store.set(SERVICE, 'dev.example.app/apiKey', token)
  expect(store.get(SERVICE, 'dev.example.app/apiKey')).toEqual(token)
  expect(() => store.set(VAULT_KEY_SERVICE, 'master-key-v1', token)).toThrow('invalid vault key')
})
