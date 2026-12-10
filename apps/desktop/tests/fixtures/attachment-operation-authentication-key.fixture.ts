// Isolate crypto instrumentation so no other test observes the module double.
// Every hash, cipher, MAC and storage operation still uses the real implementation.
import assert from 'node:assert/strict'
import { mock } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** One stage the attachment store reports as it commits. */
type AttachmentStage = string

const crypto = await import('node:crypto')
const realCreateHmac = crypto.createHmac
const domain = 'adea-chat-attachment:authentication:v1'
const derived: Buffer[] = []
const copies: Buffer[] = []
mock.module('node:crypto', () => ({
  ...crypto,
  createHmac(...args: Parameters<typeof crypto.createHmac>) {
    const hmac = realCreateHmac(...args)
    const update = hmac.update.bind(hmac)
    const digest = hmac.digest.bind(hmac)
    let authentication = false
    hmac.update = ((value: Parameters<typeof update>[0], ...rest: never[]) => {
      if (value === domain) authentication = true
      return update(value, ...rest)
    }) as typeof hmac.update
    hmac.digest = ((...rest: never[]) => {
      const value = digest(...(rest as []))
      if (authentication && Buffer.isBuffer(value)) {
        derived.push(value)
        copies.push(Buffer.from(value))
      }
      return value
    }) as typeof hmac.digest
    return hmac
  },
}))
const { createChatAttachmentStore } =
  await import('../../shell/src/dev-runtime/attachments/store.ts')
const { createSessionEventLog } = await import('../../shell/src/dev-runtime/harness/events.ts')
const root = mkdtempSync(
  join(process.env.ADEA_ATTACHMENT_FIXTURE_ROOT ?? tmpdir(), 'adea-attachment-operation-key-')
)
const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const binding = { runtimeSessionId: 'session-key-test', generation: 1 }
const deviceKey = crypto.randomBytes(32)
const originalKey = Buffer.from(deviceKey)
const scopeText = JSON.stringify([scope.accountId, scope.workspaceId, scope.runtimeNodeId])
const secret = Buffer.from(
  crypto.hkdfSync('sha256', originalKey, 'adea-chat-attachment:v1', scopeText, 32)
)
const expected = realCreateHmac('sha256', secret).update(domain).digest()
secret.fill(0)
const zero = (key: Buffer) => key.every((byte) => byte === 0)
const payload = {
  name: 'key.txt',
  mediaType: 'text/plain',
  contentBase64: Buffer.from('real bytes').toString('base64'),
}
let onStage: (stage: AttachmentStage) => void = () => {}
const store = createChatAttachmentStore({
  dataDir: root,
  scope,
  events: createSessionEventLog({ dataDir: root, scope }),
  readKey: () => deviceKey,
  assertBinding: (value) => assert.deepEqual(value, binding),
  onStage: (stage) => onStage(stage),
})
try {
  const first = store.upload(binding, payload, 'first')
  assert.equal(derived.length, 1)
  assert.ok(zero(derived[0]))
  store.upload(binding, payload, 'second')
  assert.equal(derived.length, 2)
  assert.notEqual(derived[0], derived[1])
  assert.ok(derived.every(zero))

  onStage = (stage) => {
    if (stage === 'before_commit') throw new Error('synthetic failure')
  }
  assert.throws(() => store.upload(binding, payload, 'failed'), /attachment_unavailable/)
  assert.equal(derived.length, 3)
  assert.ok(derived.every(zero))

  let nested = false
  onStage = (stage) => {
    if (stage !== 'after_commit' || nested) return
    nested = true
    const outer = derived.at(-1)
    assert.ok(outer && !zero(outer))
    store.upload(binding, payload, 'nested')
    const inner = derived.at(-1)
    assert.ok(inner)
    assert.notEqual(inner, outer)
    assert.ok(zero(inner))
    assert.ok(!zero(outer))
  }
  store.upload(binding, payload, 'outer')
  assert.equal(derived.length, 5)
  assert.ok(derived.every(zero))

  onStage = () => {}
  deviceKey[0] ^= 1
  assert.throws(() => store.upload(binding, payload, 'rotated'), /attachment_corrupt_state/)
  assert.equal(derived.length, 5)
  originalKey.copy(deviceKey)
  assert.deepEqual(store.upload(binding, payload, 'first'), first)
  assert.equal(derived.length, 6)
  assert.ok(derived.every(zero))
  assert.ok(copies.every((key) => key.equals(expected)))
  console.log('operation-local subkeys derived once, byte-identical, isolated and zeroed\n')
} finally {
  deviceKey.fill(0)
  originalKey.fill(0)
  expected.fill(0)
  for (const key of copies) key.fill(0)
  rmSync(root, { recursive: true, force: true })
}
