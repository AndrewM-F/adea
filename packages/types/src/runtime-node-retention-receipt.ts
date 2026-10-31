/** The node-signed envelope around a receipt: this signature grants no user/session authority. */
export type RuntimeNodeSignedEnvelope = Readonly<{
  version: 1
  keyId: string
  nonce: string
  issuedAt: string
  signature: string
}>
export type RuntimeNodeScope = Readonly<{ workspaceId: string; runtimeNodeId: string }>
export const RUNTIME_NODE_RECEIPT_WINDOW_MS = 120_000
export const RUNTIME_NODE_RECEIPT_FUTURE_MS = 30_000

/** Node-to-cloud purpose for trusted cleanup receipts (#1221). */
export const RUNTIME_NODE_RETENTION_RECEIPT_PURPOSE = 'retention.cleanup_receipt' as const

/** The receipt body a node signs with its active signing key. */
export type RuntimeNodeRetentionReceiptRequest = Readonly<{
  envelope: RuntimeNodeSignedEnvelope
  category: string
  receipt: Readonly<{
    coverage: string
    observedAt: string
    operation: string
    outcome: string
    requestId: string
    residualCount: number
    subjectId: string
  }>
}>

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
function decode(value: unknown, size: number): Uint8Array | null {
  if (
    typeof value !== 'string' ||
    value.length !== Math.ceil((size * 4) / 3) ||
    !/^[A-Za-z0-9_-]+$/u.test(value)
  )
    return null
  try {
    const binary = atob(value.replaceAll('-', '+').replaceAll('_', '/'))
    if (
      binary.length !== size ||
      btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '') !== value
    )
      return null
    return Uint8Array.from(binary, (character) => character.charCodeAt(0))
  } catch {
    return null
  }
}

function parseSignedEnvelope(value: unknown): RuntimeNodeSignedEnvelope | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const input = value as Record<string, unknown>
  if (
    Object.keys(input).toSorted().join(',') !== 'issuedAt,keyId,nonce,signature,version' ||
    input.version !== 1 ||
    typeof input.keyId !== 'string' ||
    !uuid.test(input.keyId) ||
    typeof input.nonce !== 'string' ||
    !uuid.test(input.nonce) ||
    typeof input.issuedAt !== 'string' ||
    input.issuedAt.length !== 24 ||
    !Number.isFinite(Date.parse(input.issuedAt)) ||
    new Date(input.issuedAt).toISOString() !== input.issuedAt ||
    !decode(input.signature, 64)
  )
    return null
  return Object.freeze({
    version: 1,
    keyId: input.keyId,
    nonce: input.nonce,
    issuedAt: input.issuedAt,
    signature: input.signature as string,
  })
}

const receiptKeys = 'coverage,observedAt,operation,outcome,requestId,residualCount,subjectId'
const opaque = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u

/**
 * Parse the body with an exact key set. Enum meaning and identity rules are
 * enforced by the retention gate, which refuses what it does not recognize.
 */
export function parseRuntimeNodeRetentionReceiptRequest(
  value: unknown
): RuntimeNodeRetentionReceiptRequest | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const body = value as Record<string, unknown>
  if (Object.keys(body).toSorted().join(',') !== 'category,envelope,receipt') return null
  const envelope = parseSignedEnvelope(body.envelope)
  if (!envelope || typeof body.category !== 'string' || !opaque.test(body.category)) return null
  const receipt = body.receipt as Record<string, unknown> | null
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return null
  if (Object.keys(receipt).toSorted().join(',') !== receiptKeys) return null
  const { coverage, observedAt, operation, outcome, requestId, residualCount, subjectId } = receipt
  if (
    typeof coverage !== 'string' ||
    typeof operation !== 'string' ||
    typeof outcome !== 'string' ||
    typeof observedAt !== 'string' ||
    typeof requestId !== 'string' ||
    typeof subjectId !== 'string' ||
    !opaque.test(coverage) ||
    !opaque.test(operation) ||
    !opaque.test(outcome) ||
    !opaque.test(requestId) ||
    !opaque.test(subjectId) ||
    !Number.isSafeInteger(residualCount) ||
    (residualCount as number) < 0 ||
    !Number.isFinite(Date.parse(observedAt)) ||
    new Date(observedAt).toISOString() !== observedAt
  )
    return null
  return Object.freeze({
    envelope,
    category: body.category,
    receipt: Object.freeze({
      coverage,
      observedAt,
      operation,
      outcome,
      requestId,
      residualCount: residualCount as number,
      subjectId,
    }),
  })
}

/**
 * SHA-256 over a fixed-order serialization of the category and receipt. Signing
 * the digest binds the whole body, so a relayed receipt cannot be re-labelled.
 */
export async function runtimeNodeRetentionReceiptDigest(
  body: Pick<RuntimeNodeRetentionReceiptRequest, 'category' | 'receipt'>
): Promise<string> {
  const { coverage, observedAt, operation, outcome, requestId, residualCount, subjectId } =
    body.receipt
  const canonical = JSON.stringify([
    'adea-runtime-node-retention-receipt',
    body.category,
    coverage,
    observedAt,
    operation,
    outcome,
    requestId,
    residualCount,
    subjectId,
  ])
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical))
  return Buffer.from(digest).toString('base64url')
}

/**
 * The signed bytes for a receipt. The domain tag and purpose are part of the
 * wire format nodes sign, so a signature made for another purpose never verifies.
 */
export async function runtimeNodeRetentionReceiptMessage(
  scope: RuntimeNodeScope,
  body: RuntimeNodeRetentionReceiptRequest
): Promise<string> {
  if (!uuid.test(scope.workspaceId) || !uuid.test(scope.runtimeNodeId))
    throw new Error('Invalid receipt scope')
  return JSON.stringify([
    'adea-runtime-node-delivery',
    body.envelope.version,
    RUNTIME_NODE_RETENTION_RECEIPT_PURPOSE,
    scope.workspaceId,
    scope.runtimeNodeId,
    body.envelope.keyId,
    body.envelope.nonce,
    body.envelope.issuedAt,
    await runtimeNodeRetentionReceiptDigest(body),
  ])
}

/** WebCrypto Ed25519 verification of a signed receipt body; no private-key persistence. */
export async function verifyRuntimeNodeRetentionReceipt(
  scope: RuntimeNodeScope,
  body: RuntimeNodeRetentionReceiptRequest,
  publicKey: string
): Promise<boolean> {
  const bytes = decode(publicKey, 32)
  if (!bytes) return false
  try {
    const key = await crypto.subtle.importKey('raw', bytes as BufferSource, 'Ed25519', false, [
      'verify',
    ])
    return await crypto.subtle.verify(
      'Ed25519',
      key,
      decode(body.envelope.signature, 64)! as BufferSource,
      new TextEncoder().encode(await runtimeNodeRetentionReceiptMessage(scope, body))
    )
  } catch {
    return false
  }
}
