import { describe, expect, test } from 'bun:test'
import { canonicalJson } from '../src/server/control-plane-client'
import {
  readLeadInputComponent,
  type LeadInputComponentPort,
} from '../src/server/lead-input-provenance'

const value = () => ({
  schemaVersion: 'adea-lead-message-input/v1',
  producerVersion: 'adea-canonical-lead-message/v1',
  policyVersion: 'adea-current-lead-message-access/v1',
  completeness: 'message_component_only',
  permission: 'none',
  intentId: 'intent',
  source: { ref: 'message:message', revision: 1, contentDigest: `sha256:${'a'.repeat(64)}` },
  scope: {
    workspaceId: 'product',
    controlPlaneWorkspaceId: 'cp',
    conversationId: 'conversation',
    conversationVersion: 1,
    visibility: 'participants',
    audienceDigest: `sha256:${'b'.repeat(64)}`,
  },
  profile: {
    agentId: 'agent',
    controlPlaneAgentId: 'cp-agent',
    profileId: 'profile',
    profileVersion: '1',
    profileRevision: 1,
  },
  audienceReference: {
    kind: 'adea-canonical-lead-message',
    workspaceId: 'product',
    intentId: 'intent',
    messageId: 'message',
  },
})
const port = (serialized: string): LeadInputComponentPort => ({
  withCurrent: async (_workspace, _intent, disclose) => disclose(serialized),
})
describe('unwired message component serialization', () => {
  test('preserves exact canonical component and never adds a grant or composition claim', async () => {
    const serialized = canonicalJson(value())
    expect(await readLeadInputComponent(port(serialized), 'cp', 'intent')).toBe(serialized)
  })
  test('missing canonical evidence stays unavailable', async () => {
    expect(
      await readLeadInputComponent({ withCurrent: async () => undefined }, 'cp', 'intent')
    ).toBeUndefined()
  })
  test.each(['schemaVersion', 'producerVersion', 'policyVersion', 'completeness', 'permission'])(
    'refuses changed %s',
    async (key) => {
      const input = { ...value(), [key]: 'upgraded' }
      await expect(
        readLeadInputComponent(port(canonicalJson(input)), 'cp', 'intent')
      ).rejects.toThrow()
    }
  )
  test('refuses unknown claims, mismatched references, revisions, digests and selectors', async () => {
    const inputs = [
      { ...value(), completeTranscript: true },
      { ...value(), source: { ...value().source, revision: 2 } },
      { ...value(), source: { ...value().source, contentDigest: 'not-a-digest' } },
      { ...value(), audienceReference: { ...value().audienceReference, messageId: 'other' } },
      { ...value(), scope: { ...value().scope, controlPlaneWorkspaceId: 'other' } },
      { ...value(), profile: { ...value().profile, profileRevision: 0 } },
      { ...value(), intentId: 'other' },
    ]
    for (const input of inputs)
      await expect(
        readLeadInputComponent(port(canonicalJson(input)), 'cp', 'intent')
      ).rejects.toThrow()
  })
  test('refuses malformed, oversized and noncanonical serialized input', async () => {
    for (const input of ['{', 'x'.repeat(16_385), JSON.stringify(value()), 'null'])
      await expect(readLeadInputComponent(port(input), 'cp', 'intent')).rejects.toThrow()
  })
})
