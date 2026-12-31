import { describe, expect, test } from 'bun:test'
import type { AgentSummary } from '@adea-ai/types'
import { createEffect, createRoot, createSignal, flush } from 'solid-js'

import { projectAgentRoster, sameAgentSummary } from '../../src/agent-roster-model'
import { keyedRows } from '../../src/keyed-rows'

const profile = (patch: Partial<AgentSummary['profile']> = {}): AgentSummary['profile'] => ({
  checkedAt: '2026-12-14T00:00:00.000Z',
  id: 'pfv_profile',
  revision: 1,
  state: 'available',
  version: 'pfv_1',
  ...patch,
})

const agent = (id: string, patch: Partial<AgentSummary> = {}): AgentSummary => ({
  avatarRef: '/avatars/ada.png',
  characterRef: 'star',
  createdAt: '2026-12-14T00:00:00.000Z',
  id,
  isWorkspaceLead: false,
  keepsMemory: true,
  lifecycleState: 'active',
  modelProfileId: 'mp_1',
  name: `Agent ${id}`,
  presentationMetadata: { badge: 'star' },
  profile: profile(),
  profileSettings: true,
  projectId: 'project-1',
  revision: 3,
  roleSummary: 'Keeps the lane moving',
  runsLeadTurns: true,
  updatedAt: '2026-12-14T00:00:00.000Z',
  workspaceId: 'workspace-1',
  ...patch,
})

const cloneAgent = (value: AgentSummary): AgentSummary => ({
  ...value,
  presentationMetadata: { ...value.presentationMetadata },
  profile: { ...value.profile },
  ...(value.external ? { external: { ...value.external } } : {}),
})

const providers = [
  { provider: 'grok_bot' as const, name: 'Grok Bot', detail: 'Grok' },
  { provider: 'openai_dot' as const, name: 'OpenAI dot', detail: 'Dot' },
]

test('ordering and provider links are projected in one pass with no array scans', () => {
  const list = [
    agent('ext-pending', {
      external: {
        provider: 'grok_bot',
        state: 'pending',
        webhookSet: true,
        sharedContext: true,
      },
    }),
    agent('own-a'),
    agent('ext-ready', {
      external: {
        provider: 'openai_dot',
        state: 'ready',
        webhookSet: true,
        sharedContext: true,
      },
    }),
    agent('own-b'),
  ]
  let indexReads = 0
  let scanCalls = 0
  const counted = new Proxy(list, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) indexReads += 1
      if (prop === 'filter' || prop === 'flatMap' || prop === 'map') scanCalls += 1
      return Reflect.get(target, prop, receiver)
    },
  })

  const projection = projectAgentRoster(counted, providers)

  expect(projection.orderedAgents.map((entry) => entry.id)).toEqual([
    'own-a',
    'own-b',
    'ext-pending',
    'ext-ready',
  ])
  // Only a ready link takes its provider card away; the pending Grok link leaves it.
  expect(projection.linkedProviderMask).toBe(2)
  expect(indexReads).toBe(list.length)
  expect(scanCalls).toBe(0)
})

describe('sameAgentSummary', () => {
  const base = agent('a', {
    external: {
      provider: 'grok_bot',
      state: 'ready',
      webhookSet: true,
      sharedContext: true,
      groups: true,
      ownerUserId: 'user-1',
    },
  })
  test('treats a fresh object with the same fields as the same row', () => {
    expect(sameAgentSummary(base, cloneAgent(base))).toBe(true)
    expect(sameAgentSummary(base, base)).toBe(true)
  })

  test('detects a change in every field, including fields updatedAt does not track', () => {
    const cases: [string, AgentSummary][] = [
      ['id', { ...base, id: 'other' }],
      ['name', { ...base, name: 'Other' }],
      ['roleSummary', { ...base, roleSummary: undefined }],
      ['lifecycleState', { ...base, lifecycleState: 'draft' }],
      ['isWorkspaceLead', { ...base, isWorkspaceLead: true }],
      ['runsLeadTurns', { ...base, runsLeadTurns: false }],
      ['keepsMemory', { ...base, keepsMemory: false }],
      ['profileSettings', { ...base, profileSettings: false }],
      ['modelProfileId', { ...base, modelProfileId: undefined }],
      ['avatarRef', { ...base, avatarRef: undefined }],
      ['characterRef', { ...base, characterRef: undefined }],
      ['projectId', { ...base, projectId: undefined }],
      ['revision', { ...base, revision: 4 }],
      ['createdAt', { ...base, createdAt: '2026-12-13T00:00:00.000Z' }],
      ['updatedAt', { ...base, updatedAt: '2026-12-15T00:00:00.000Z' }],
      ['workspaceId', { ...base, workspaceId: 'workspace-2' }],
      ['profile id', { ...base, profile: { ...base.profile, id: 'other' } }],
      ['profile state', { ...base, profile: { ...base.profile, state: 'unavailable' } }],
      ['profile version', { ...base, profile: { ...base.profile, version: 'pfv_2' } }],
      ['profile revision', { ...base, profile: { ...base.profile, revision: 2 } }],
      ['profile checkedAt', { ...base, profile: { ...base.profile, checkedAt: undefined } }],
      ['external absent', { ...base, external: undefined }],
      ['external provider', { ...base, external: { ...base.external!, provider: 'openai_dot' } }],
      ['external state', { ...base, external: { ...base.external!, state: 'pending' } }],
      ['external webhookSet', { ...base, external: { ...base.external!, webhookSet: false } }],
      [
        'external sharedContext',
        { ...base, external: { ...base.external!, sharedContext: false } },
      ],
      ['external groups', { ...base, external: { ...base.external!, groups: false } }],
      ['external owner', { ...base, external: { ...base.external!, ownerUserId: 'user-2' } }],
      ['metadata value', { ...base, presentationMetadata: { badge: 'other' } }],
      ['metadata key', { ...base, presentationMetadata: { other: 'star' } }],
      ['metadata extra', { ...base, presentationMetadata: { badge: 'star', extra: '1' } }],
    ]
    for (const [label, changed] of cases) {
      expect(sameAgentSummary(base, changed), label).toBe(false)
    }
  })
})

test('a fresh equal roster notifies no row; one status change notifies one row', () => {
  const items = Array.from({ length: 64 }, (_, index) => agent(`agent-${index}`))
  const [list, setList] = createSignal<readonly AgentSummary[]>(items)
  let notifications = 0
  const { rows, dispose } = createRoot((disposeRoot) => ({
    rows: keyedRows(list, (entry) => entry.id, sameAgentSummary),
    dispose: disposeRoot,
  }))
  const stops = rows().map((row) =>
    createRoot((disposeRow) => {
      createEffect(
        () => row.item(),
        () => {
          notifications += 1
        }
      )
      return disposeRow
    })
  )
  flush()
  expect(notifications).toBe(items.length)
  notifications = 0

  setList(items.map(cloneAgent))
  flush()
  expect(notifications).toBe(0)

  notifications = 0
  const changed = items.map(cloneAgent)
  const target = changed[32]!
  changed[32] = { ...target, profile: { ...target.profile, state: 'unavailable' } }
  setList(changed)
  flush()
  expect(notifications).toBe(1)

  for (const stop of stops) stop()
  dispose()
})
