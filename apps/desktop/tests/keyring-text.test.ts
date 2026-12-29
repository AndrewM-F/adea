import { describe, expect, test } from 'bun:test'

import { createSecretsKeychainPort } from '../shell/src/desktop-auth-store'
import type { BunSecretsApi } from '../shell/src/dev-runtime/vault'
import { fromKeyringText, keyringTextSecrets, toKeyringText } from '../shell/src/keyring-text'
import {
  EXTERNAL_AGENT_ACCOUNTS,
  EXTERNAL_AGENT_KEYS_ACCOUNT,
  externalAgentKeysInItems,
} from '../shell/src/local-agent/external-agent-secrets'

/** gnome-keyring over a keyring with no password: what its plain-text file gives back. */
function plainTextKeyring() {
  const items = new Map<string, string>()
  const api: BunSecretsApi = {
    get: async ({ name }) => {
      const written = items.get(name)
      return written === undefined ? null : /[\\\n]/.test(written) ? '' : written.trim()
    },
    set: async ({ name, value }) => void items.set(name, value),
    delete: async ({ name }) => items.delete(name),
  }
  return { api, items }
}

const WEBHOOK = JSON.stringify({ url: 'https://code.grok.test/webhooks/1', key: 'k'.repeat(64) })

describe('values in a Linux keyring without a password', () => {
  test('a Grok Bot webhook saved after the reply key is kept, and found after a restart', async () => {
    const { api, items } = plainTextKeyring()
    const open = async () =>
      externalAgentKeysInItems(
        await createSecretsKeychainPort({
          secrets: keyringTextSecrets(api),
          accounts: EXTERNAL_AGENT_ACCOUNTS,
          wait: async () => {},
        })
      )
    const store = await open()
    store.set('c1:reply-key', 'A'.repeat(43))
    await store.flushed?.()
    // Nothing to protect yet, so the entry stays as earlier versions wrote it.
    expect(items.get(EXTERNAL_AGENT_KEYS_ACCOUNT)).toStartWith('{')
    store.set('c1:webhook', WEBHOOK)
    await store.flushed?.()
    const restarted = await open()
    expect(restarted.get('c1:reply-key')).toBe('A'.repeat(43))
    expect(restarted.get('c1:webhook')).toBe(WEBHOOK)
  })

  test.each([
    ['a backslash', 'a\\b'],
    ['a line break', 'a\nb'],
    ['spaces at the ends', ' a '],
    ['other scripts', '\\é•🔑'],
    ['its own prefix', 'adea-base64:x'],
  ])('%s comes back as it was', async (_, value) => {
    const secrets = keyringTextSecrets(plainTextKeyring().api)
    await secrets.set({ service: 's', name: 'n', value })
    expect(await secrets.get({ service: 's', name: 'n' })).toBe(value)
  })

  test.each([
    'adea-base64:',
    'adea-base64:x',
    'adea-base64:Zm9v', // "foo" is always written literally
    'adea-base64:IGFiYw==!!', // ignored punctuation after padding
    'adea-base64:IGFiYw', // missing padding
    'adea-base64:IP8=', // leading space and invalid UTF-8
  ])('preserves a legacy literal the writer cannot emit: %s', (stored) => {
    expect(fromKeyringText(stored)).toBe(stored)
  })

  test('an exact encoding is indistinguishable from the same legacy literal', () => {
    const stored = 'adea-base64:IGFiYw=='
    expect(toKeyringText(' abc')).toBe(stored)
    expect(fromKeyringText(stored)).toBe(' abc')
    expect(fromKeyringText(toKeyringText(stored))).toBe(stored)
  })

  test('a value every keyring keeps is stored and read as it is', () => {
    for (const value of ['plain', '{"a":"b c"}', 'é•']) {
      expect(toKeyringText(value)).toBe(value)
      expect(fromKeyringText(value)).toBe(value)
    }
  })
})
