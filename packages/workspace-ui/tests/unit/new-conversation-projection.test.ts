// The New conversation projection helpers keep the exact ordering, labels and model resolution of
// the model functions while reusing work when a refresh returns the same data in new objects.
import { describe, expect, test } from 'bun:test'
import type { AgentSummary, ProjectSummary, WorkspaceMemberSummary } from '@adea-ai/types'

import { audienceChoices, describeHumans } from '../../src/group-audience-model'
import { pickedModel, projectSelectableModels } from '../../src/lead-model-state'
import {
  newConversationAgents,
  newConversationGroupAgents,
  newConversationProjects,
} from '../../src/new-conversation-model'
import {
  createMemberPeopleCache,
  groupChoicesExcluding,
  pickedModelFallback,
  projectAgentDirectory,
  projectGroupAudience,
  projectMemberPeople,
  projectProjectDirectory,
  reconcileSelectableModels,
  selectableModelKey,
} from '../../src/new-conversation-support'

const connRef = (digit: string) => `mconn_${digit.repeat(32)}`

const agent = (id: string, name: string, extra: Partial<AgentSummary> = {}): AgentSummary =>
  ({
    id,
    name,
    lifecycleState: 'active',
    isWorkspaceLead: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    workspaceId: 'w',
    presentationMetadata: {},
    profile: { id: `p-${id}`, state: 'ready', version: '1' },
    ...extra,
  }) as unknown as AgentSummary

const cloneAgent = (entry: AgentSummary): AgentSummary =>
  ({
    ...entry,
    profile: { ...entry.profile },
    presentationMetadata: { ...entry.presentationMetadata },
    ...(entry.external ? { external: { ...entry.external } } : {}),
  }) as AgentSummary

const members: WorkspaceMemberSummary[] = [
  { userId: 'me', displayName: 'Morgan', role: 'owner' },
  { userId: 'u1', displayName: 'Dana', role: 'member' },
  { userId: 'u2', displayName: 'Dana', role: 'admin' },
  { userId: 'u3', displayName: null, role: 'member' },
]

const projects = Array.from({ length: 12 }, (_, index) => ({
  id: `p-${index}`,
  name: `Project ${index}`,
  lifecycleState: index % 3 === 0 ? 'archived' : 'active',
  sortOrder: (index * 5) % 12,
  workspaceId: 'w',
})) as unknown as readonly ProjectSummary[]

describe('new conversation projections', () => {
  test('Agents project in model order and reuse an equal refresh', () => {
    const agents = [
      agent('regular', 'Regular'),
      agent('lead', 'Octy', { isWorkspaceLead: true }),
      agent('archived', 'Archived', { lifecycleState: 'archived' }),
      agent('external', 'Grok Bot', {
        external: {
          provider: 'grok_bot',
          state: 'ready',
          webhookSet: true,
          sharedContext: true,
          groups: true,
          ownerUserId: 'me',
        },
      }),
    ]
    const first = projectAgentDirectory(undefined, agents)
    expect(first.choices).toEqual(newConversationAgents(agents))
    expect([...first.directory.entries()]).toEqual([
      ...new Map(agents.map((entry) => [entry.id, entry])).entries(),
    ])
    expect(first.choiceById.get('regular')).toBe(agents[0])
    expect(first.choiceById.get('archived')).toBeUndefined()
    const clone = agents.map(cloneAgent)
    expect(projectAgentDirectory(first, clone)).toBe(first)
    const renamed = [...clone]
    renamed[0] = { ...renamed[0]!, name: 'Renamed' }
    const next = projectAgentDirectory(first, renamed)
    expect(next).not.toBe(first)
    expect(next.choices[0]?.name).toBe('Octy')
    expect(next.choices[1]?.name).toBe('Renamed')
    expect(
      groupChoicesExcluding(
        projectGroupAudience(undefined, first.choices, 'me'),
        next.choices[0]!
      ).map((entry) => entry.id)
    ).toEqual(
      newConversationGroupAgents(first.choices, 'me')
        .filter((entry) => entry.id !== next.choices[0]!.id)
        .map((entry) => entry.id)
    )
  })

  test('people labels match the group audience model and stay stable across equal members', () => {
    const expected = describeHumans(
      audienceChoices({
        agents: [],
        excludeUserId: 'me',
        members,
        workspaces: [],
      }).humans
    ).map(({ choice, detail, label }) => ({ id: choice.userId, name: label, roleSummary: detail }))
    const first = projectMemberPeople(undefined, members, 'me')
    expect(first.people).toEqual(expected)
    expect(
      projectMemberPeople(
        first,
        members.map((member) => ({ ...member })),
        'me'
      )
    ).toBe(first)
    const next = projectMemberPeople(
      first,
      [{ ...members[0]!, role: 'member' }, ...members.slice(1)],
      'me'
    )
    expect(next).not.toBe(first)
    const cache = createMemberPeopleCache()
    expect(cache.read(members, 'me')).toBe(
      cache.read(
        members.map((member) => ({ ...member })),
        'me'
      )
    )
  })

  test('projects keep active order, id lookup and identity on equal refreshes', () => {
    const first = projectProjectDirectory(undefined, projects)
    expect(first.choices).toEqual(newConversationProjects(projects))
    expect(first.byId.get('p-1')).toBe(first.choices.find((project) => project.id === 'p-1'))
    expect(
      projectProjectDirectory(
        first,
        projects.map((project) => ({ ...project }))
      )
    ).toBe(first)
    const changed = projectProjectDirectory(
      first,
      projects.map((project, index) => (index === 0 ? { ...project, name: 'Renamed' } : project))
    )
    expect(changed).not.toBe(first)
  })

  test('selectable models reconcile equal fields and the picked-model fallback matches pickedModel', () => {
    const connections = {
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
          connectionRef: connRef('a'),
          revision: 1,
          provider: 'anthropic',
          accountRef: 'acct-1',
          authKind: 'api_key',
          fundingSource: 'byo_api',
          status: 'active',
          models: [
            {
              providerModel: 'model-1',
              readiness: { ready: true, reasonCode: 'READY', remedy: null },
              thinkingLevels: ['low', 'high'],
            },
          ],
        },
      ],
    }
    const projected = projectSelectableModels(connections)
    expect(reconcileSelectableModels(undefined, projected)).toBe(projected)
    expect(
      reconcileSelectableModels(projected, projectSelectableModels(structuredClone(connections)))
    ).toBe(projected)
    const changed = projectSelectableModels({
      ...connections,
      connections: [{ ...connections.connections[0]!, accountRef: 'acct-2' }],
    })
    expect(reconcileSelectableModels(projected, changed)).toBe(changed)
    const exactChoice = projected[0]!.choice
    expect(selectableModelKey(exactChoice)).toBe(`${connRef('a')}\u0000model-1`)
    expect(pickedModelFallback(projected, connections, exactChoice)).toBeNull()
    const revoked = {
      ...connections,
      connections: [
        { ...connections.connections[0]!, connectionRef: connRef('b'), status: 'revoked' },
        connections.connections[0]!,
      ],
    }
    const replacement = projectSelectableModels(revoked)
    const oldChoice = { connectionRef: connRef('b'), providerModel: 'model-1' }
    expect(pickedModelFallback(replacement, revoked, oldChoice)).toEqual(
      pickedModel(revoked, oldChoice)
    )
    expect(
      pickedModelFallback(
        replacement,
        {
          ...revoked,
          connections: [
            { ...connections.connections[0]!, connectionRef: connRef('b'), status: 'active' },
          ],
        },
        oldChoice
      )
    ).toBeNull()
  })
})
