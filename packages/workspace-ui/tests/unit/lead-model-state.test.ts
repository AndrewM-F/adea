import { expect, test } from 'bun:test'
import type {
  ApiModelConnectionsResponse,
  ApiModelFundingView,
  ApiWorkspaceModelDefaults,
} from '@adea-ai/api-client/model-connections'

import {
  MODEL_READINESS_REASON_CODES,
  blockedFundingMessage,
  modelDefaultsChoices,
  modelReadinessReady,
  modelReadinessRemedy,
  projectModelFunding,
  projectModelReadiness,
  projectRoleModel,
  projectSelectableModels,
  roleModelChoice,
  subtasksFollowLead,
} from '../../src/lead-model-state'

const connectionRef = `mconn_${'a'.repeat(32)}`
const choice = { connectionRef, providerModel: 'fixture-model' }
const connections: ApiModelConnectionsResponse = {
  availability: 'available',
  canManage: true,
  target: {
    location: 'local_device',
    harness: 'pi_durable',
    harnessVersion: '1.0.0',
    providerBinding: 'pi_durable_models',
  },
  connections: [
    {
      connectionRef,
      revision: 1,
      provider: 'fixture-provider',
      accountRef: 'provider-account',
      authKind: 'api_key',
      fundingSource: 'byo_api',
      status: 'active',
      models: [
        {
          providerModel: choice.providerModel,
          readiness: { ready: true, reasonCode: 'READY', remedy: null },
        },
      ],
    },
  ],
}
const binding = {
  workspaceId: 'workspace',
  executionId: 'execution',
  attemptId: 'attempt',
  selectionRef: `msel_${'b'.repeat(32)}`,
  selectionRevision: 3,
}
const now = Date.parse('2026-10-08T12:00:00.000Z')
const funding: ApiModelFundingView = {
  schemaVersion: 'model-funding-display/v1',
  ...binding,
  state: 'ready',
  provider: 'fixture-provider',
  providerModel: 'fixture-model',
  accountRef: 'provider-account',
  authKind: 'api_key',
  fundingSource: 'byo_api',
  fundingOwner: {
    kind: 'workspace_account',
    displayName: 'Explicit funder',
    ownerRef: 'funding-owner',
    revision: 2,
  },
  authorityRevision: 4,
  expiresAt: '2026-10-08T12:01:00.000Z',
}
const projectFunding = (view: unknown = funding, current = true, at = now) =>
  projectModelFunding(view, binding, { current, now: at })

test('every bounded readiness failure has safe actionable copy and READY has no remedy', () => {
  expect(modelReadinessRemedy('READY')).toBeNull()
  for (const reason of MODEL_READINESS_REASON_CODES.filter((code) => code !== 'READY')) {
    const remedy = modelReadinessRemedy(reason)
    expect(remedy?.action).toBeTruthy()
    expect(remedy?.message).toBeTruthy()
    expect(projectModelReadiness({ ready: false, reasonCode: reason }).reasonCode).toBe(reason)
  }
  expect(modelReadinessRemedy('CREDENTIAL_REVOKED')?.action).toBe('manage_credentials')
  expect(modelReadinessRemedy('QUOTA_EXHAUSTED')?.action).toBe('review_provider_quota')
  expect(modelReadinessRemedy('WORKSPACE_GRANT_REVOKED')?.action).toBe('review_workspace_access')
})

test('unknown reasons, contradictory readiness and provider error text never qualify or leak', () => {
  const unsafe = 'secret provider failure text'
  for (const assessment of [
    null,
    { ready: true, reasonCode: unsafe },
    { ready: false, reasonCode: 'READY' },
    { ready: true, reasonCode: 'CREDENTIAL_REVOKED' },
  ]) {
    const projected = projectModelReadiness(assessment)
    expect(projected.ready).toBe(false)
    expect(projected.reasonCode).toBe('READINESS_UNAVAILABLE')
    expect(JSON.stringify(projected)).not.toContain(unsafe)
  }
  expect(
    projectModelReadiness({
      ready: false,
      reasonCode: 'CREDENTIAL_REVOKED',
      remedy: { action: unsafe, message: unsafe },
    }).remedy?.action
  ).toBe('manage_credentials')
  expect(projectModelReadiness({ ready: true, reasonCode: 'READY' })).toEqual({
    ready: true,
    reasonCode: 'READY',
    remedy: null,
  })
})

test('the fast ready predicate matches the projected readiness and keeps unsafe inputs closed', () => {
  const cases: unknown[] = [
    null,
    undefined,
    'READY',
    [],
    {},
    { ready: true },
    { ready: false },
    { ready: true, reasonCode: 'READY' },
    { ready: false, reasonCode: 'READY' },
    { ready: true, reasonCode: 'CREDENTIAL_EXPIRED' },
    { ready: true, reasonCode: 'secret upstream failure' },
    { ready: false, reasonCode: 'CREDENTIAL_EXPIRED', remedy: { message: 'hidden' } },
    ...MODEL_READINESS_REASON_CODES.flatMap((reasonCode) => [
      { ready: reasonCode === 'READY', reasonCode },
      { ready: reasonCode !== 'READY', reasonCode },
    ]),
  ]
  for (const value of cases)
    expect(modelReadinessReady(value)).toBe(projectModelReadiness(value).ready)
  const first = projectModelReadiness({ ready: false, reasonCode: 'CREDENTIAL_REVOKED' })
  if (first.remedy) (first.remedy as { message: string }).message = 'changed'
  expect(
    projectModelReadiness({ ready: false, reasonCode: 'CREDENTIAL_REVOKED' }).remedy?.message
  ).not.toBe('changed')
})

test('model text validation keeps Unicode, rejects control characters and trims exactly', () => {
  const original = connections.connections[0]!
  const withModel = (providerModel: string) => ({
    ...connections,
    connections: [
      {
        ...original,
        models: [{ ...original.models[0]!, providerModel }],
      },
    ],
  })
  expect(projectSelectableModels(withModel('provider/模型-🚀'))).toHaveLength(1)
  for (const bad of ['', ' lead', 'lead ', 'bad\u0000model', 'bad\u007fmodel', 'bad\u0085model'])
    expect(projectSelectableModels(withModel(bad))).toEqual([])
})

test('lead, child and direct defaults remain independent, and malformed overrides never fall back', () => {
  const defaults: ApiWorkspaceModelDefaults = { revision: 1, lead: choice }
  expect(roleModelChoice(defaults, 'lead')).toEqual(choice)
  expect(roleModelChoice(defaults, 'child')).toBeNull()
  expect(roleModelChoice(defaults, 'direct')).toBeNull()
  expect(roleModelChoice(defaults, 'direct', choice)).toEqual(choice)
  expect(roleModelChoice(defaults, 'lead', null)).toBeNull()
  expect(roleModelChoice(defaults, 'lead', { ...choice, providerModel: '' })).toBeNull()
  expect(roleModelChoice({ ...defaults, revision: -1 }, 'lead')).toBeNull()
})

test('selection requires a listed active ready model with complete model metadata', () => {
  expect(projectSelectableModels(connections)).toEqual([
    {
      choice,
      provider: 'fixture-provider',
      accountRef: 'provider-account',
      authKind: 'api_key',
      fundingSource: 'byo_api',
    },
  ])
  expect(projectRoleModel(connections, { revision: 1, lead: choice }, 'lead')?.choice).toEqual(
    choice
  )
  expect(projectRoleModel(connections, { revision: 1, lead: choice }, 'direct')).toBeNull()
  expect(projectRoleModel(connections, { revision: 1 }, 'direct', choice)?.choice).toEqual(choice)
  expect(
    projectRoleModel(connections, { revision: 1, lead: choice }, 'lead', {
      ...choice,
      providerModel: 'unlisted',
    })
  ).toBeNull()
  const original = connections.connections[0]!
  for (const change of [
    { status: 'revoked' },
    { accountRef: '' },
    { provider: '' },
    { authKind: 'unknown' },
    { fundingSource: 'unknown' },
    { revision: 0 },
    {
      models: [
        {
          providerModel: choice.providerModel,
          readiness: { ready: true, reasonCode: 'CREDENTIAL_REVOKED' },
        },
      ],
    },
  ])
    expect(
      projectSelectableModels({ ...connections, connections: [{ ...original, ...change }] })
    ).toEqual([])
  expect(projectSelectableModels({ ...connections, availability: 'unavailable' })).toEqual([])
  expect(projectSelectableModels({ ...connections, target: null })).toEqual([])
})

test('ambiguous duplicate connection or model identity cannot be selected', () => {
  const original = connections.connections[0]!
  expect(
    projectSelectableModels({
      ...connections,
      connections: [original, { ...original, accountRef: 'other-account' }],
    })
  ).toEqual([])
  expect(
    projectSelectableModels({
      ...connections,
      connections: [{ ...original, models: [...original.models, ...original.models] }],
    })
  ).toEqual([])
})

test('a native-only subscription login is never offered to the Pi lead, while an API key connection is', () => {
  // The machine assesses each connection for the Pi Durable target: a harness subscription login
  // (Claude Code or Codex sign-in) is usable only by its native harness, so it reads as
  // AUTH_MODE_UNSUPPORTED there. Adea offers exactly what the machine says the Pi lead can use.
  const subscriptionRef = `mconn_${'c'.repeat(32)}`
  const subscription = { connectionRef: subscriptionRef, providerModel: 'claude-sonnet' }
  const original = connections.connections[0]!
  const mixed: ApiModelConnectionsResponse = {
    ...connections,
    connections: [
      original,
      {
        ...original,
        connectionRef: subscriptionRef,
        provider: 'anthropic',
        accountRef: 'claude-code-login',
        authKind: 'provider_subscription',
        fundingSource: 'external_subscription',
        models: [
          {
            providerModel: subscription.providerModel,
            readiness: {
              ready: false,
              reasonCode: 'AUTH_MODE_UNSUPPORTED',
              remedy: null,
            },
          },
        ],
      },
    ],
  }
  const offered = projectSelectableModels(mixed)
  expect(offered.map((model) => [model.choice.connectionRef, model.authKind])).toEqual([
    [connectionRef, 'api_key'],
  ])
  expect(projectRoleModel(mixed, { revision: 1, lead: choice }, 'lead')?.authKind).toBe('api_key')
  // A saved or explicit lead choice of the native-only login never resolves, and never falls back
  // to the API key connection.
  expect(projectRoleModel(mixed, { revision: 1, lead: subscription }, 'lead')).toBeNull()
  expect(projectRoleModel(mixed, { revision: 1, lead: choice }, 'lead', subscription)).toBeNull()
  // Its recovery path is choosing authentication this runtime supports, not fixing a credential.
  expect(projectModelReadiness(mixed.connections[1]!.models[0]!.readiness).remedy?.action).toBe(
    'choose_supported_auth'
  )
})

test('model projections leave frozen defaults and unrelated draft/persona state intact', () => {
  const state = Object.freeze({
    defaults: Object.freeze({ revision: 1, lead: Object.freeze({ ...choice }) }),
    draft: 'Unsent question',
    persona: Object.freeze({ name: 'My designated lead', instructions: 'Customized persona' }),
  })
  const before = JSON.stringify(state)
  roleModelChoice(state.defaults, 'direct', choice)
  projectRoleModel(connections, state.defaults, 'lead')
  expect(JSON.stringify(state)).toBe(before)
})

test('ready funding displays exact authenticated provider identity and explicit funder separately', () => {
  expect(projectFunding()).toEqual(funding)
  const projected = projectFunding()
  expect(projected.state).toBe('ready')
  if (projected.state === 'ready') {
    expect(projected.accountRef).toBe('provider-account')
    expect(projected.fundingOwner.ownerRef).toBe('funding-owner')
    expect(projected.fundingOwner.revision).toBe(2)
    expect(projected.fundingOwner.kind).toBe('workspace_account')
  }
})

test('funding mismatch in each immutable scope pin fails closed without exposing ready metadata', () => {
  for (const [key, value] of Object.entries({
    workspaceId: 'other-workspace',
    executionId: 'other-execution',
    attemptId: 'other-attempt',
    selectionRef: `msel_${'c'.repeat(32)}`,
    selectionRevision: 4,
  })) {
    const projected = projectFunding({ ...funding, [key]: value })
    expect(projected.state).toBe('blocked')
    expect(JSON.stringify(projected)).not.toContain('Explicit funder')
    expect(JSON.stringify(projected)).not.toContain('provider-account')
  }
})

test('missing explicit funding ownership is never inferred from provider account metadata', () => {
  const withoutOwner = {
    ...funding,
    fundingOwner: undefined,
    accountOwner: {
      ownerRef: 'provider-account',
      kind: 'provider_account',
      displayName: 'Account owner',
      revision: 1,
    },
  }
  expect(projectFunding(withoutOwner).state).toBe('blocked')
  for (const owner of [
    null,
    { ...funding.fundingOwner, revision: 0 },
    { ...funding.fundingOwner, ownerRef: '' },
    { ...funding.fundingOwner, kind: 'user' },
    { ...funding.fundingOwner, displayName: '' },
  ])
    expect(projectFunding({ ...funding, fundingOwner: owner }).state).toBe('blocked')
})

test('expired, stale, failed and malformed funding views cannot retain a ready label', () => {
  for (const view of [
    null,
    { ...funding, schemaVersion: 'model-funding-display/v2' },
    { ...funding, expiresAt: 'invalid' },
    { ...funding, expiresAt: new Date(now).toISOString() },
    { ...funding, authorityRevision: 0 },
    { ...funding, credentialRef: 'secret-reference' },
    { ...funding, fundingOwner: { ...funding.fundingOwner, credential: 'secret' } },
  ])
    expect(projectFunding(view).state).toBe('blocked')
  expect(projectFunding(funding, false).state).toBe('blocked')
  expect(projectFunding(funding, true, Number.NaN).state).toBe('blocked')
  expect(projectFunding(funding, true, now + 60_001).state).toBe('blocked')
})

test('blocked funding uses only the bounded reason/remedy and suppresses all ready fields', () => {
  const blocked = {
    schemaVersion: 'model-funding-display/v1',
    ...binding,
    state: 'blocked',
    reasonCode: 'CREDENTIAL_REVOKED',
  }
  expect(projectFunding(blocked)).toEqual({
    state: 'blocked',
    reasonCode: 'CREDENTIAL_REVOKED',
    remedy: modelReadinessRemedy('CREDENTIAL_REVOKED'),
  })
  expect(projectFunding({ ...blocked, reasonCode: 'secret upstream error' }).reasonCode).toBe(
    'READINESS_UNAVAILABLE'
  )
  expect(projectFunding({ ...blocked, reasonCode: 'READY' }).state).toBe('blocked')
})

const blockedRead = (reasonCode: string) =>
  projectFunding({
    schemaVersion: 'model-funding-display/v1',
    ...binding,
    state: 'blocked',
    reasonCode,
  })

const ownerOfKind = (kind: string) => ({
  ...funding,
  fundingSource: 'byo_api',
  fundingOwner: { ...(funding as { fundingOwner: object }).fundingOwner, kind },
})

test('a bring-your-own payer that is Adea-paid is blocked, other payers stay ready', () => {
  expect(projectFunding(ownerOfKind('adea_account')).state).toBe('blocked')
  expect(projectFunding(ownerOfKind('workspace_account')).state).toBe('ready')
  expect(projectFunding(ownerOfKind('provider_account')).state).toBe('ready')
})

test('a blocked payer read shows its remedy and an unnamed block stays generic', () => {
  expect(blockedFundingMessage(blockedRead('QUOTA_EXHAUSTED'))).toBe(
    `Payer blocked. ${modelReadinessRemedy('QUOTA_EXHAUSTED')!.message}`
  )
  expect(blockedFundingMessage(blockedRead('secret upstream error'))).toBe(
    'Payer authorization unavailable'
  )
  expect(blockedFundingMessage(null)).toBe('Payer authorization unavailable')
})

test('funding scope extras cannot enter the ready projection and freshness must be explicitly true', () => {
  const extraScope = { ...binding, credentialRef: 'PRIVATE-CALLER-REF' }
  const projected = projectModelFunding(funding, extraScope, { current: true, now })
  expect(projected.state).toBe('blocked')
  expect(JSON.stringify(projected)).not.toContain('PRIVATE-CALLER-REF')
  expect(
    projectModelFunding(funding, binding, { current: 'truthy' as unknown as boolean, now }).state
  ).toBe('blocked')
})

test('a calendar-invalid future expiry is not normalized into fresh funding', () => {
  expect(projectFunding({ ...funding, expiresAt: '2027-02-31T12:00:00.000Z' }).state).toBe(
    'blocked'
  )
})

test('the lead model also becomes the child default until a child is chosen', () => {
  const other = { connectionRef, providerModel: 'other-model' }
  expect(modelDefaultsChoices({ revision: 0 }, 'lead', choice)).toEqual({
    lead: choice,
    child: choice,
  })
  expect(modelDefaultsChoices(null, 'lead', choice)).toEqual({ lead: choice, child: choice })
  // An explicitly different child choice is never replaced by a lead change.
  expect(modelDefaultsChoices({ revision: 3, child: other }, 'lead', choice)).toEqual({
    lead: choice,
    child: other,
  })
  const third = { connectionRef, providerModel: 'third-model' }
  expect(modelDefaultsChoices({ revision: 3, lead: third, child: other }, 'lead', choice)).toEqual({
    lead: choice,
    child: other,
  })
  // Other roles change only themselves and keep every saved choice.
  expect(
    modelDefaultsChoices({ revision: 3, lead: other, direct: other }, 'child', choice)
  ).toEqual({ lead: other, child: choice, direct: other })
  expect(modelDefaultsChoices({ revision: 3 }, 'direct', choice)).toEqual({ direct: choice })
})

test('Threads follow the lead until a different Threads model is picked', () => {
  const connect = { connectionRef, providerModel: 'deepseek-v4.1-flash' }
  const mimo = { connectionRef, providerModel: 'mimo-v2.6-flash' }
  // Connect gave the lead and Threads the same model: Threads follows.
  const connected = { revision: 1, lead: connect, child: connect }
  expect(subtasksFollowLead(connected)).toBe(true)
  expect(subtasksFollowLead(null)).toBe(true)
  expect(subtasksFollowLead({ revision: 1, lead: connect })).toBe(true)
  // Changing the lead moves Threads with it.
  expect(modelDefaultsChoices(connected, 'lead', mimo)).toEqual({ lead: mimo, child: mimo })
  // An explicit, different Threads pick sticks across lead changes.
  const picked = { revision: 2, lead: connect, child: mimo }
  expect(subtasksFollowLead(picked)).toBe(false)
  expect(modelDefaultsChoices(picked, 'lead', choice)).toEqual({ lead: choice, child: mimo })
  // Picking the lead's model for Threads returns it to following.
  expect(subtasksFollowLead({ revision: 3, lead: mimo, child: mimo })).toBe(true)
})

test('a Threads model picked on purpose survives the lead passing through it (A → B → C)', () => {
  const a = { connectionRef, providerModel: 'model-a' }
  const b = { connectionRef, providerModel: 'model-b' }
  const c = { connectionRef, providerModel: 'model-c' }
  // Lead A, Threads explicitly pinned to B.
  const pin = b
  let saved: Parameters<typeof modelDefaultsChoices>[0] = { revision: 1, lead: a, child: b }
  expect(subtasksFollowLead(saved, pin)).toBe(false)
  // Lead → B: Threads stay B, and the equal pair is still pinned, not following.
  saved = { revision: 2, ...modelDefaultsChoices(saved, 'lead', b, pin) }
  expect(saved).toEqual({ revision: 2, lead: b, child: b })
  expect(subtasksFollowLead(saved, pin)).toBe(false)
  // Re-read: a fresh copy of the saved defaults and the stored pin decide the same way.
  const reread = JSON.parse(JSON.stringify(saved)) as typeof saved
  const storedPin = JSON.parse(JSON.stringify(pin)) as typeof pin
  expect(subtasksFollowLead(reread, storedPin)).toBe(false)
  // Lead → C: the pinned Threads model is not overwritten.
  expect(modelDefaultsChoices(reread, 'lead', c, storedPin)).toEqual({ lead: c, child: b })
  // Without the pin the same saved pair reads as following.
  expect(modelDefaultsChoices(reread, 'lead', c, null)).toEqual({ lead: c, child: c })
  // A pin for a model Threads no longer use does not hold.
  expect(subtasksFollowLead({ revision: 4, lead: c, child: c }, b)).toBe(true)
})
