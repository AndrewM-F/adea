import { afterEach, expect, test } from 'bun:test'
import { generateContentKey, importContentKey } from '@adea-ai/runtime-gateway-protocol/content-key'
import { createRelayContent } from '../../src/relay-content'

const workspaceId = 'workspace-1'
const subtle = globalThis.crypto.subtle
const realDecrypt = subtle.decrypt.bind(subtle)
let decrypts = 0
subtle.decrypt = ((...args: Parameters<SubtleCrypto['decrypt']>) => {
  decrypts += 1
  return realDecrypt(...args)
}) as SubtleCrypto['decrypt']
afterEach(() => {
  decrypts = 0
})

async function setup() {
  const raw = await generateContentKey(1)
  const key = await importContentKey(raw.ckv, raw.raw)
  return createRelayContent({ session: { contentKeys: async () => [key] }, workspaceId })
}

test('a body listed again opens from memory, and only the exact seal does', async () => {
  const content = await setup()
  const body = await content.seal('m1', 'body', 'hello there')
  expect(await content.open(body)).toBe('hello there')
  expect(await content.open({ ...body })).toBe('hello there')
  expect(decrypts).toBe(1)
  // The same ciphertext presented for another message is opened, and refused, not remembered.
  await expect(content.open({ ...body, messageId: 'm2' })).rejects.toThrow()
  expect(decrypts).toBe(2)
  // An edit is a new seal, so it opens to its own text.
  const edited = await content.seal('m1', 'body', 'hello again')
  expect(await content.open(edited)).toBe('hello again')
  expect(decrypts).toBe(3)
})

test('a seal that fails to open is tried again next time', async () => {
  const content = await setup()
  const body = await content.seal('m1', 'body', 'hello')
  const tampered = { ...body, ciphertext: `${body.ciphertext.slice(0, -2)}AA` }
  await expect(content.open(tampered)).rejects.toThrow()
  await expect(content.open(tampered)).rejects.toThrow()
  expect(decrypts).toBe(2)
})
