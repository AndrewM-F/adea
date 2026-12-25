// Chat-app tokens on Linux: every binding's token in one Secret Service item (Bun.secrets reads
// only accounts declared at boot, and a binding id is made at pairing), read back after a restart,
// removed with the last binding, and never readable while a refused write is unconfirmed.
import { describe, expect, test } from 'bun:test'

import { createSecretsKeychainPort } from '../shell/src/desktop-auth-store'
import type { BunSecretsApi } from '../shell/src/dev-runtime/vault'
import {
  createMessagingTokenStore,
  MESSAGING_TOKENS_ACCOUNT,
} from '../shell/src/local-agent/messaging/token-store'

const SERVICE = 'com.adea.desktop.messaging'
const ITEM = `${SERVICE}/${MESSAGING_TOKENS_ACCOUNT}`

function fakeSecrets(seed: Record<string, string> = {}, fail?: { set?: Error }) {
  const items = new Map<string, string>(Object.entries(seed))
  const api: BunSecretsApi = {
    get: async ({ service, name }) => items.get(`${service}/${name}`) ?? null,
    set: async ({ service, name, value }) => {
      if (fail?.set) throw fail.set
      items.set(`${service}/${name}`, value)
    },
    delete: async ({ service, name }) => items.delete(`${service}/${name}`),
  }
  return { api, items }
}

const portOver = (api: BunSecretsApi, onWriteFailure?: (problem: string) => void) =>
  createSecretsKeychainPort({
    secrets: api,
    service: SERVICE,
    accounts: [MESSAGING_TOKENS_ACCOUNT],
    ...(onWriteFailure ? { onWriteFailure } : {}),
  })

describe('messaging tokens in one credential-store item', () => {
  test('bindings made after boot are stored, read at once, and survive a restart', async () => {
    const { api, items } = fakeSecrets()
    const port = await portOver(api)
    const tokens = createMessagingTokenStore(port)
    tokens.set('binding-a', JSON.stringify({ token: 'discord-token' }))
    tokens.set('binding-b', 'telegram-token')
    // The connector starts the binding's worker straight away: the token is there before the
    // keyring write lands.
    expect(tokens.get('binding-a')).toBe(JSON.stringify({ token: 'discord-token' }))
    await port.flushed()
    expect([...items.keys()]).toEqual([ITEM])

    const restarted = createMessagingTokenStore(await portOver(api))
    expect(restarted.get('binding-a')).toBe(JSON.stringify({ token: 'discord-token' }))
    expect(restarted.get('binding-b')).toBe('telegram-token')
    expect(restarted.get('binding-c')).toBeUndefined()
  })

  test('revoking removes only that token, and the last one removes the item', async () => {
    const { api, items } = fakeSecrets()
    const port = await portOver(api)
    const tokens = createMessagingTokenStore(port)
    tokens.set('binding-a', 'a')
    tokens.set('binding-b', 'b')
    tokens.delete('binding-a')
    tokens.delete('binding-missing')
    await port.flushed()
    expect(JSON.parse(items.get(ITEM)!)).toEqual({ 'binding-b': 'b' })
    tokens.delete('binding-b')
    await port.flushed()
    expect(items.has(ITEM)).toBe(false)
    expect(tokens.get('binding-b')).toBeUndefined()
  })

  test('a malformed item reads as no tokens rather than failing the shell', async () => {
    const { api } = fakeSecrets({ [ITEM]: '{not json' })
    const tokens = createMessagingTokenStore(await portOver(api))
    expect(tokens.get('binding-a')).toBeUndefined()
  })

  test('linking another bot never drops the tokens of a damaged item', async () => {
    const cut = '{"binding-a":"a","binding-b":"b'
    const damaged = fakeSecrets({ [ITEM]: cut })
    const port = await portOver(damaged.api)
    const tokens = createMessagingTokenStore(port)
    expect(() => tokens.set('binding-c', 'c')).toThrow(/damaged/)
    expect(tokens.get('binding-c')).toBeUndefined()
    await port.flushed()
    expect(damaged.items.get(ITEM)).toBe(cut)

    // One entry this version cannot read is kept beside the others.
    const partly = fakeSecrets({ [ITEM]: '{"binding-a":"a","binding-b":{"sealed":"b"}}' })
    const partlyPort = await portOver(partly.api)
    const others = createMessagingTokenStore(partlyPort)
    others.set('binding-c', 'c')
    others.delete('binding-a')
    await partlyPort.flushed()
    expect(others.get('binding-b')).toBeUndefined()
    expect(JSON.parse(partly.items.get(ITEM)!)).toEqual({
      'binding-b': { sealed: 'b' },
      'binding-c': 'c',
    })
  })

  test('an empty token is refused', async () => {
    const { api } = fakeSecrets()
    const tokens = createMessagingTokenStore(await portOver(api))
    expect(() => tokens.set('binding-a', '')).toThrow(/cannot be empty/)
  })

  test('a keyring that refused a write is reported, and later writes fail instead of pretending', async () => {
    const { api } = fakeSecrets({}, { set: new Error('locked') })
    const problems: string[] = []
    const port = await portOver(api, (problem) => problems.push(problem))
    const tokens = createMessagingTokenStore(port)
    tokens.set('binding-a', 'a')
    await expect(port.flushed()).rejects.toThrow()
    expect(problems.length).toBe(1)
    expect(() => tokens.set('binding-b', 'b')).toThrow()
    expect(tokens.get('binding-b')).toBeUndefined()
  })

  test('a refused write forgets only itself, not a token stored while another was settling', async () => {
    const fail: { set?: Error } = {}
    const { api, items } = fakeSecrets({}, fail)
    const tokens = createMessagingTokenStore(await portOver(api))
    // Two bots linked at once, each waiting for the keyring.
    tokens.set('binding-a', 'a')
    const first = tokens.flushed()
    tokens.set('binding-b', 'b')
    await Promise.all([first, tokens.flushed()])
    expect(JSON.parse(items.get(ITEM)!)).toEqual({ 'binding-a': 'a', 'binding-b': 'b' })

    fail.set = new Error('locked')
    tokens.set('binding-c', 'c')
    await expect(tokens.flushed()).rejects.toThrow()
    expect(tokens.get('binding-c')).toBeUndefined()
    expect(tokens.get('binding-a')).toBe('a')
    expect(tokens.get('binding-b')).toBe('b')
  })
})
