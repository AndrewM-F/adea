import { expect, test } from 'bun:test'

import {
  parseRuntimeNodeRetentionReceiptRequest,
  runtimeNodeRetentionReceiptDigest,
  runtimeNodeRetentionReceiptMessage,
  verifyRuntimeNodeRetentionReceipt,
} from '../src/runtime-node-retention-receipt'

const scope = {
  workspaceId: '12345678-1234-4234-8234-123456789012',
  runtimeNodeId: '12345678-1234-4234-8234-123456789013',
}
const input = {
  version: 1 as const,
  keyId: '12345678-1234-4234-8234-123456789014',
  nonce: '12345678-1234-4234-8234-123456789015',
  issuedAt: '2026-10-07T19:30:00.000Z',
  signature: Buffer.alloc(64).toString('base64url'),
}

const receiptBody = {
  category: 'messages',
  receipt: {
    coverage: 'primary',
    observedAt: '2026-10-07T19:30:00.000Z',
    operation: 'delete',
    outcome: 'completed',
    requestId: '12345678-1234-4234-8234-123456789016',
    residualCount: 0,
    subjectId: 'subject-1',
  },
}

test('retention receipt signatures bind the purpose, the body digest and the envelope', async () => {
  const keys = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify'])
  const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', keys.publicKey)).toString(
    'base64url'
  )
  const sign = async (body: typeof receiptBody & { envelope: typeof input }) =>
    Buffer.from(
      await crypto.subtle.sign(
        'Ed25519',
        keys.privateKey,
        new TextEncoder().encode(await runtimeNodeRetentionReceiptMessage(scope, body))
      )
    ).toString('base64url')
  const envelope = { ...input, signature: '' }
  const signed = {
    ...receiptBody,
    envelope: { ...envelope, signature: await sign({ ...receiptBody, envelope }) },
  }
  const parsed = parseRuntimeNodeRetentionReceiptRequest(signed)!
  expect(parsed).not.toBeNull()
  expect(await verifyRuntimeNodeRetentionReceipt(scope, parsed, publicKey)).toBe(true)

  // The signed bytes are a fixed wire format: domain tag, version, purpose, scope, envelope, digest.
  expect(await runtimeNodeRetentionReceiptMessage(scope, parsed)).toBe(
    JSON.stringify([
      'adea-runtime-node-delivery',
      1,
      'retention.cleanup_receipt',
      scope.workspaceId,
      scope.runtimeNodeId,
      input.keyId,
      input.nonce,
      input.issuedAt,
      await runtimeNodeRetentionReceiptDigest(parsed),
    ])
  )

  // A signature made for another purpose never verifies a receipt.
  const otherPurposeSignature = Buffer.from(
    await crypto.subtle.sign(
      'Ed25519',
      keys.privateKey,
      new TextEncoder().encode(
        JSON.stringify([
          'adea-runtime-node-delivery',
          1,
          'another.purpose',
          scope.workspaceId,
          scope.runtimeNodeId,
          input.keyId,
          input.nonce,
          input.issuedAt,
        ])
      )
    )
  ).toString('base64url')
  expect(
    await verifyRuntimeNodeRetentionReceipt(
      scope,
      { ...parsed, envelope: { ...parsed.envelope, signature: otherPurposeSignature } },
      publicKey
    )
  ).toBe(false)
  for (const field of ['workspaceId', 'runtimeNodeId'] as const)
    expect(
      await verifyRuntimeNodeRetentionReceipt({ ...scope, [field]: input.nonce }, parsed, publicKey)
    ).toBe(false)
  expect(
    await verifyRuntimeNodeRetentionReceipt(scope, parsed, Buffer.alloc(32).toString('base64url'))
  ).toBe(false)

  // Any change to a receipt field, however small, breaks the signed digest.
  for (const tamper of [
    { receipt: { ...receiptBody.receipt, observedAt: '2026-10-07T19:30:00.001Z' } },
    { receipt: { ...receiptBody.receipt, requestId: '12345678-1234-4234-8234-123456789099' } },
    { receipt: { ...receiptBody.receipt, outcome: 'failed' } },
    { category: 'logs' },
  ]) {
    expect(
      await verifyRuntimeNodeRetentionReceipt(
        scope,
        { ...parsed, ...tamper } as typeof parsed,
        publicKey
      )
    ).toBe(false)
  }
})

test('retention receipt parser is exact: no extra fields, bounded and canonical', () => {
  const valid = { ...receiptBody, envelope: { ...input, signature: input.signature } }
  expect(parseRuntimeNodeRetentionReceiptRequest(valid)).not.toBeNull()
  const invalid: unknown[] = [
    null,
    [],
    { ...valid, extra: true },
    { ...valid, receipt: { ...receiptBody.receipt, extra: 1 } },
    { ...valid, receipt: { ...receiptBody.receipt, requestId: undefined } },
    { ...valid, receipt: { ...receiptBody.receipt, residualCount: -1 } },
    { ...valid, receipt: { ...receiptBody.receipt, residualCount: 1.5 } },
    { ...valid, receipt: { ...receiptBody.receipt, observedAt: '2026-10-07' } },
    { ...valid, receipt: { ...receiptBody.receipt, subjectId: 'has space' } },
    { ...valid, category: '' },
    { ...valid, envelope: { ...input, extra: 1 } },
    { ...valid, envelope: { ...input, version: 2 } },
    { ...valid, envelope: { ...input, nonce: 'not-uuid' } },
    { ...valid, envelope: { ...input, issuedAt: '2026-10-07T19:30:00Z' } },
    { ...valid, envelope: { ...input, signature: input.signature + '=' } },
    // Base64url's unused final bits must be canonical as well.
    { ...valid, envelope: { ...input, signature: 'A'.repeat(85) + 'B' } },
  ]
  for (const value of invalid) expect(parseRuntimeNodeRetentionReceiptRequest(value)).toBeNull()
})
