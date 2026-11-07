// Contract conformance pin for #36's remaining box.
//
// The box asks that "Adea builds against the pinned SDK without importing
// Control Plane server/domain/database/Restate packages". The hygiene half is
// proven — a repository-wide search finds no such import — but nothing consumed
// a *pinned* SDK either, so the contracts are mirrored locally (the
// decision-layer contract, the execution-location policy, the event-inbox
// schema) and a divergence would have been silent.
//
// This pins the mirror instead of adding a dependency: the checked-in fixture is
// a `decision-resolution` v1.1 payload exactly as the Control Plane resolver emits it
// (control-plane#558 is the contract's home), and it must decode through the
// consumer's own strict decoder. A renamed required field, a bumped version, or
// a missing nested field fails here — which is what makes keeping the mirror
// safe rather than a private copy that drifts.
import { expect, test } from 'bun:test'

import {
  DECISION_RESOLUTION_CONTRACT_VERSION,
  DecisionLayerProtocolError,
  decodeDecisionLayerResolution,
} from '../src/chat/composer/decision-layer'
import fixture from './fixtures/control-plane-decision-resolution-v1.json'

function clone(): Record<string, unknown> {
  return JSON.parse(JSON.stringify(fixture)) as Record<string, unknown>
}

test('the checked-in Control Plane resolution decodes through the consumer contract', () => {
  const decoded = decodeDecisionLayerResolution(clone())
  // The version the consumer declares and the version the fixture carries must
  // agree — that is the pin the two sides share.
  expect(decoded.contractVersion).toEqual({
    major: DECISION_RESOLUTION_CONTRACT_VERSION.major,
    minor: DECISION_RESOLUTION_CONTRACT_VERSION.minor,
  })
  expect(decoded.schemaVersion).toBe(1)
  // Everything the composer reads is present and typed.
  expect(decoded.resolution.harness.harnessId).toBe('claude-code')
  expect(decoded.resolution.model).toEqual({ modelId: 'claude-sonnet-4' })
  expect(decoded.mode).toBe('customize')
  expect(decoded.resolution.runtime).toMatchObject({
    kind: 'local',
    host: 'desktop',
    transport: 'direct-local',
  })
  expect(decoded.resolution.sandbox).toMatchObject({ mode: 'managed' })
  expect(decoded.resolution.delegation).toMatchObject({
    fanOut: 'none',
    promotion: 'review-required',
    identity: { servicePrincipalId: 'svc_adea-desktop' },
    childCeiling: { runtimeDefinitionId: decoded.resolution.runtime.runtimeDefinitionId },
  })
  expect(decoded.resolutionDigest).toMatch(/^sha256:[a-f0-9]{64}$/)
  // The trace explains every resolved output, which is what the composer
  // surfaces when a pin is not what the user asked for.
  expect(Object.keys(decoded.trace).toSorted()).toEqual([
    'capabilities',
    'contextPackage',
    'delegation',
    'harness',
    'model',
    'runtime',
    'sandbox',
    'skills',
  ])
  for (const entry of Object.values(decoded.trace)) {
    expect(['explicit-pin', 'project-default', 'profile-default', 'policy-default']).toContain(
      entry.source
    )
  }
})

test('drift between the mirror and the Control Plane contract fails here', () => {
  const renamedField = clone()
  renamedField.digest = renamedField.resolutionDigest
  delete renamedField.resolutionDigest

  const bumpedSchema = clone()
  bumpedSchema.schemaVersion = 2

  const bumpedContract = clone()
  bumpedContract.contractVersion = { major: 2, minor: 0 }

  const emptyModel = clone()
  ;(emptyModel.resolution as Record<string, unknown>).model = {}

  const missingRuntime = clone()
  delete (missingRuntime.resolution as Record<string, unknown>).runtime

  // Every runtime is the Local composition on a named host; the removed kinds
  // and the remote transport no longer decode.
  const runtimeWith = (patch: Record<string, unknown>) => {
    const drifted = clone()
    const output = drifted.resolution as Record<string, Record<string, unknown>>
    output.runtime = { ...output.runtime, ...patch }
    return drifted
  }
  const missingHost = clone()
  delete ((missingHost.resolution as Record<string, unknown>).runtime as Record<string, unknown>)
    .host

  const missingMode = clone()
  delete missingMode.mode

  const unknownDiagnostic = clone()
  unknownDiagnostic.diagnostics = ['SOMETHING_NEW']

  // v1.2 denial-only codes come back as a 422, never inside a resolution.
  const denialAsDiagnostic = clone()
  denialAsDiagnostic.diagnostics = ['SANDBOX_PIN_MISMATCH']

  const missingDelegationIdentity = clone()
  delete (
    (missingDelegationIdentity.resolution as Record<string, unknown>).delegation as Record<
      string,
      unknown
    >
  ).identity

  for (const [label, drifted] of [
    ['a renamed required field', renamedField],
    ['a bumped schema version', bumpedSchema],
    ['a bumped contract major', bumpedContract],
    ['a model entry that is neither resolved nor withheld', emptyModel],
    ['a missing nested runtime', missingRuntime],
    ['a removed self-hosted runtime kind', runtimeWith({ kind: 'self-hosted' })],
    ['a removed cloud runtime kind', runtimeWith({ kind: 'cloud' })],
    ['a removed remote transport', runtimeWith({ transport: 'remote-gateway' })],
    ['an unknown host', runtimeWith({ host: 'cloud' })],
    ['a runtime without its host', missingHost],
    ['a resolution without its mode', missingMode],
    ['a diagnostic the contract does not name', unknownDiagnostic],
    ['a denial-only code inside a resolution', denialAsDiagnostic],
    ['a delegation without its identity', missingDelegationIdentity],
  ] as const) {
    expect(() => decodeDecisionLayerResolution(drifted), label).toThrow(DecisionLayerProtocolError)
  }
})
