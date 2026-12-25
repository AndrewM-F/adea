import { expect, test } from 'bun:test'
import type { CurrentLeadTurnProduct } from '@adea-ai/db'
import { leadIntentEvidence, readFenceEnvelope } from '../src/server/lead-product-reader'
import { PI_DEVICE_RELAY_INTENT_LIFETIME_MS as RELAY_INTENT_LIFETIME_MS } from '@adea-ai/types/pi-device-relay'
const workspaceId = `wsp_${'0'.repeat(26)}`
const actorUserId = crypto.randomUUID()
const now = Date.UTC(2026, 9, 8, 12)
const adeaWorkspaceId = crypto.randomUUID()
const messageId = crypto.randomUUID()
const sealedPrompt = {
  workspaceId,
  messageId,
  field: 'prompt' as const,
  ckv: 1,
  nonce: 'n'.repeat(16),
  ciphertext: 'c'.repeat(40),
}
const product: CurrentLeadTurnProduct = {
  workspaceId: adeaWorkspaceId,
  agentWorkspaceId: adeaWorkspaceId,
  controlPlaneWorkspaceId: workspaceId,
  intentId: crypto.randomUUID(),
  intentCreatedAt: new Date(now - 1_000).toISOString(),
  channelId: crypto.randomUUID(),
  channelVersion: 2,
  channelVisibility: 'participants',
  conversationProjectId: null,
  inGroup: false,
  audience: [actorUserId],
  messageId,
  messageVersion: 1,
  actorUserId,
  agentId: crypto.randomUUID(),
  controlPlaneAgentId: `agt_${'0'.repeat(26)}`,
  profileId: 'profile-canonical',
  profileVersion: 'version-canonical',
  profileRevision: 1,
  sealedPrompt,
  rollbackFence: null,
  dispatchPermitted: true,
}

test('intent evidence pins the original actor and profile, with a stable bounded expiry', () => {
  const evidence = leadIntentEvidence(product, 300_000, now)
  expect(evidence).toMatchObject({
    workspaceId,
    messageRef: `message:${messageId}`,
    principalRef: `user:${actorUserId}`,
    canonicalActorPrincipalId: `user:${actorUserId}`,
    profileId: product.profileId,
    profileVersion: product.profileVersion,
    expiresAt: new Date(now - 1_000 + 300_000).toISOString(),
  })
  // The machine sets the audience.
  expect(evidence).not.toHaveProperty('allowedPrincipalIds')
  expect(leadIntentEvidence(product, 300_000, now + 1_000)).toEqual(evidence)
  const widened = { ...product, audience: [...product.audience, crypto.randomUUID()] }
  expect(leadIntentEvidence(widened, 300_000, now)?.scopeRef).not.toBe(evidence?.scopeRef)
  expect(leadIntentEvidence(product, 300_000, now + 300_000)).toBeUndefined()
  expect(
    leadIntentEvidence(
      { ...product, intentCreatedAt: new Date(now + 1).toISOString() },
      300_000,
      now
    )
  ).toBeUndefined()
})

test('a conversation filed in a project still sends the Pi host no project, unchanged', () => {
  const filed = { ...product, conversationProjectId: crypto.randomUUID() }
  // The host reads projectId as a Control Plane scope and refuses unknown fields, so the intent a
  // released host receives is byte-for-byte what it was before the conversation had a project.
  expect(leadIntentEvidence(filed, 300_000, now)).toEqual(leadIntentEvidence(product, 300_000, now))
  expect(leadIntentEvidence(filed, 300_000, now)?.projectId).toBeNull()
})

test('stored requested role references enter the evidence and its scope binding', () => {
  const requestedModelSelections = {
    lead: { selectionRef: `msel_${'a'.repeat(32)}`, selectionRevision: 1 },
    child: { selectionRef: `msel_${'b'.repeat(32)}`, selectionRevision: 2 },
  }
  const original = leadIntentEvidence(product, 300_000, now)
  const explicit = leadIntentEvidence({ ...product, requestedModelSelections }, 300_000, now)
  expect(explicit?.requestedModelSelections).toEqual(requestedModelSelections)
  // Model picks mean the composer was in Customize; without them it was Auto.
  expect(explicit?.decisionMode).toBe('customize')
  expect(leadIntentEvidence(product, 300_000, now)?.decisionMode).toBe('auto')
  expect(explicit?.scopeRef).not.toBe(original?.scopeRef)
  expect(explicit?.expiresAt).toBe(original?.expiresAt)
})

test('the prompt reaches the machine only sealed, and a turn without a sealed prompt has no evidence', () => {
  const evidence = leadIntentEvidence(product, 300_000, now)
  expect(evidence?.sealedPrompt).toEqual({
    ckv: 1,
    nonce: sealedPrompt.nonce,
    ciphertext: sealedPrompt.ciphertext,
  })
  expect(evidence).not.toHaveProperty('prompt')
  const { sealedPrompt: _sealed, ...plaintext } = product
  expect(leadIntentEvidence({ ...plaintext, prompt: 'readable' }, 300_000, now)).toBeUndefined()
})

test('only a dispatchable unfenced admission or a well-formed fence is accepted', () => {
  expect(readFenceEnvelope(product, now)).toBeNull()
  expect(readFenceEnvelope({ ...product, dispatchPermitted: false }, now)).toBeUndefined()
  const rollbackFence = {
    fencedAt: new Date(now - 1).toISOString(),
    reason: 'operator_intervention',
    actor: { kind: 'operator' as const, operatorId: 'ops.1' },
  }
  const fenced = { ...product, dispatchPermitted: false, rollbackFence }
  expect(readFenceEnvelope(fenced, now)).toEqual(rollbackFence)
  expect(readFenceEnvelope({ ...fenced, dispatchPermitted: true }, now)).toBeUndefined()
  expect(
    readFenceEnvelope(
      { ...fenced, rollbackFence: { ...rollbackFence, fencedAt: new Date(now + 1).toISOString() } },
      now
    )
  ).toBeUndefined()
  expect(
    readFenceEnvelope({ ...fenced, rollbackFence: { ...rollbackFence, reason: 'other' } }, now)
  ).toBeUndefined()
})

test('a relay intent may wait 15 min for its machine, as long as the relay queue keeps a command', () => {
  expect(RELAY_INTENT_LIFETIME_MS).toBe(15 * 60_000)
  const admitted = Date.parse(product.intentCreatedAt)
  expect(leadIntentEvidence(product, RELAY_INTENT_LIFETIME_MS, now)?.expiresAt).toBe(
    new Date(admitted + 15 * 60_000).toISOString()
  )
  // Handed over at minute 14 it still is; at minute 15 it is gone.
  expect(
    leadIntentEvidence(product, RELAY_INTENT_LIFETIME_MS, admitted + 14 * 60_000)
  ).toBeDefined()
  expect(
    leadIntentEvidence(product, RELAY_INTENT_LIFETIME_MS, admitted + 15 * 60_000)
  ).toBeUndefined()
})
