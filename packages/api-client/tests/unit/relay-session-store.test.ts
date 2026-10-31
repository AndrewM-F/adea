import { expect, test } from 'bun:test'
import {
  generateRelayEncryptionKeyPair,
  generateRelaySigningKeyPair,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import {
  openStoredRelaySession,
  sealStoredRelaySession,
  type RelaySessionRecord,
} from '../../src/relay-session'

const workspaceId = 'workspace-1'

async function sessionRecord(): Promise<RelaySessionRecord> {
  const signing = await generateRelaySigningKeyPair('session')
  return {
    key: { keyId: signing.keyId, publicKey: signing.publicKey, privateKey: signing.privateKey },
    encryption: await generateRelayEncryptionKeyPair(),
  }
}

test("the session's encryption key is stored only sealed, under a key that cannot be exported", async () => {
  const record = await sessionRecord()
  const stored = await sealStoredRelaySession(workspaceId, record)
  expect(JSON.stringify(stored)).not.toContain(record.encryption.privateKey)
  expect(Object.values(stored.encryption)).not.toContain(record.encryption.privateKey)
  expect(stored.wrappingKey.extractable).toBe(false)
  expect(await openStoredRelaySession(workspaceId, stored)).toEqual(record)
})

test('a record kept for another workspace, a plain-text key or a tampered seal is no record', async () => {
  const record = await sessionRecord()
  const stored = await sealStoredRelaySession(workspaceId, record)
  expect(await openStoredRelaySession('workspace-2', stored)).toBeUndefined()
  expect(await openStoredRelaySession(workspaceId, record)).toBeUndefined()
  const sealed = stored.encryption.sealed.slice()
  sealed[0] = (sealed[0] ?? 0) ^ 1
  expect(
    await openStoredRelaySession(workspaceId, {
      ...stored,
      encryption: { ...stored.encryption, sealed },
    })
  ).toBeUndefined()
  expect(await openStoredRelaySession(workspaceId, undefined)).toBeUndefined()
})
