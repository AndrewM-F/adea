// Channel-list refresh reads project ownership and group members as one snapshot: an unchanged
// refresh does not ask per conversation, and hidden project chats stay hidden.
import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createLocalAgent } from '../shell/src/local-agent/service'
import { projectChannelKey } from '../shell/src/local-agent/project-conversations'
import {
  openLocalAgentStore,
  type LocalAgentStore,
  type ProjectChannelBinding,
} from '../shell/src/local-agent/store'
import { standInEngine } from './support/engine-stand-in'

const WORKSPACE = 'wrk_personal'
const STAMP = '2026-11-03T00:00:00.000Z'
const SCOPE = { accountId: 'owner', workspaceId: WORKSPACE, runtimeNodeId: 'node' }
const OTHER_SCOPE = { accountId: 'other', workspaceId: WORKSPACE, runtimeNodeId: 'node' }

const dirs: string[] = []
const stores: LocalAgentStore[] = []
afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const project = (id: string, name: string, sortOrder: number, lifecycleState = 'active') => ({
  id,
  workspaceId: WORKSPACE,
  name,
  iconKey: 'folder',
  sourceKind: 'none' as const,
  accent: null,
  lifecycleState: lifecycleState as 'active' | 'archived',
  visibility: 'workspace' as const,
  sortOrder,
  createdAt: STAMP,
  updatedAt: STAMP,
  version: 1,
})

function channel(
  id: string,
  kind: 'project' | 'group' | 'direct_agent',
  title: string,
  order: number
) {
  return {
    id,
    kind,
    title,
    agentId: kind === 'direct_agent' ? 'agent-x' : null,
    version: 1,
    lifecycleState: 'active' as const,
    visibility: kind === 'project' ? ('workspace' as const) : ('participants' as const),
    sortOrder: order,
    createdAt: STAMP,
    updatedAt: STAMP,
    idempotencyKey: null,
  }
}

function projectChannel(
  store: LocalAgentStore,
  id: string,
  projectId: string,
  title: string,
  order: number,
  binding: ProjectChannelBinding
) {
  store.insertProjectChannel(
    {
      ...channel(id, 'project', title, order),
      idempotencyKey: projectChannelKey(binding.scope, `primary:${projectId}`),
    },
    binding
  )
}

const trackedMethods = [
  'projectChannelBinding',
  'projectChannelOwner',
  'project',
  'channelByKey',
  'channelAgents',
  'projectDirectory',
  'channelsByKeyPrefix',
  'channelAgentsByChannel',
  'listChannels',
  'listProjects',
  'runningLeadTurns',
  'waitingLeadTurns',
  'channelReads',
  'insertProjectChannel',
] as const

function track(store: LocalAgentStore) {
  const counts: Record<string, number> = {}
  for (const name of trackedMethods) {
    const original = store[name] as (...args: unknown[]) => unknown
    ;(store as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
      counts[name] = (counts[name] ?? 0) + 1
      return original.apply(store, args)
    }
  }
  return {
    counts,
    reset: () => {
      for (const name of trackedMethods) delete counts[name]
    },
  }
}

async function call(local: ReturnType<typeof createLocalAgent>, method: string, path: string) {
  const answer = await local.request({
    method,
    path: `/v1/workspaces/${WORKSPACE}${path}`,
  })
  if (!answer.handled) throw new Error(`unhandled ${method} ${path}`)
  return answer as { handled: true; status: number; body: any }
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'local-agent-list-cost-'))
  dirs.push(dir)
  const path = join(dir, 'conversations.sqlite')
  const store = openLocalAgentStore(path)
  stores.push(store)

  const projects = 120
  const seededPrimaries = 100
  for (let index = 0; index < projects; index += 1) {
    const id = `project-${String(index).padStart(3, '0')}`
    store.insertProject(project(id, `Project ${index}`, index))
    if (index < seededPrimaries)
      projectChannel(
        store,
        `primary-${String(index).padStart(3, '0')}`,
        id,
        `Project ${index}`,
        index,
        { scope: SCOPE, projectId: id, primary: true }
      )
  }
  store.insertProject(project('project-archived', 'Archived project', 200, 'archived'))
  projectChannel(store, 'archived-ch', 'project-archived', 'Archived project', 200, {
    scope: SCOPE,
    projectId: 'project-archived',
    primary: true,
  })
  store.insertProject(project('project-foreign', 'Foreign project', 201))
  projectChannel(store, 'foreign-ch', 'project-foreign', 'Foreign project', 201, {
    scope: OTHER_SCOPE,
    projectId: 'project-foreign',
    primary: true,
  })
  store.insertProject(project('project-malformed', 'Malformed project', 202))
  projectChannel(store, 'malformed-ch', 'project-malformed', 'Malformed project', 202, {
    scope: SCOPE,
    projectId: 'project-malformed',
    primary: true,
  })

  const groupAgents = ['agent-c', 'agent-a', 'agent-b']
  for (let index = 0; index < 20; index += 1) {
    store.insertGroupChannel(
      channel(`group-${String(index).padStart(3, '0')}`, 'group', `Group ${index}`, 300 + index),
      groupAgents
    )
    store.appendMessage({
      id: `group-message-${index}`,
      channelId: `group-${String(index).padStart(3, '0')}`,
      sender: { kind: 'agent', agentId: 'agent-a' },
      bodySealed: {
        workspaceId: WORKSPACE,
        messageId: `group-message-${index}`,
        field: 'body',
        ckv: 1,
        nonce: 'n',
        ciphertext: 'c',
      },
      bodyStatus: null,
      mentions: [],
      replyToMessageId: null,
      threadRootMessageId: null,
      createdAt: STAMP,
      updatedAt: STAMP,
      idempotencyKey: null,
    })
  }
  for (let index = 0; index < 10; index += 1)
    store.insertChannel(
      channel(
        `direct-${String(index).padStart(3, '0')}`,
        'direct_agent',
        `Direct ${index}`,
        400 + index
      )
    )

  // One damaged binding row must hide only its conversation, as the single-row reader did.
  const raw = new Database(path)
  raw
    .query('UPDATE project_channel_bindings SET binding = ? WHERE channel_id = ?')
    .run('{', 'malformed-ch')
  raw.close()

  const tracked = track(store)
  const local = createLocalAgent({
    store,
    scope: () =>
      ({
        identity: {},
        pairing: { controlPlaneWorkspaceId: WORKSPACE, relay: { principalId: 'user:u' } },
      }) as never,
    host: () => undefined,
    roamTurns: standInEngine(),
    now: () => new Date(STAMP),
    authorizeProjectConversations: async () => ({ scope: SCOPE, assertCurrent() {} }),
  })
  return { store, local, tracked, groupAgents, projects, seededPrimaries }
}

describe('local agent list projection cost', () => {
  test('unchanged channel refresh is one project snapshot with no per-channel ownership reads', async () => {
    const { store, local, tracked, groupAgents, projects, seededPrimaries } = fixture()

    const first = await call(local, 'GET', '/channels')
    const firstList = first.body as any[]
    const ids = new Set(firstList.map((entry) => entry.id))

    // 120 active project primaries (20 created here), 20 groups, 10 directs; 3 hidden.
    expect(firstList).toHaveLength(150)
    expect(ids.has('foreign-ch')).toBe(false)
    expect(ids.has('malformed-ch')).toBe(false)
    expect(ids.has('archived-ch')).toBe(false)
    const primaries = firstList.filter((entry) => entry.kind === 'project')
    expect(primaries).toHaveLength(projects)
    expect(primaries.filter((entry) => entry.isPrimaryProjectChannel)).toHaveLength(projects)
    for (let index = 0; index < projects; index += 1) {
      const id = `project-${String(index).padStart(3, '0')}`
      expect(primaries.find((entry) => entry.projectId === id)).toBeDefined()
      if (index < seededPrimaries)
        expect(ids.has(`primary-${String(index).padStart(3, '0')}`)).toBe(true)
    }
    const group = firstList.find((entry) => entry.id === 'group-000')
    expect(group.participants.slice(1)).toEqual(
      groupAgents.map((agentId) => ({ kind: 'agent', agentId }))
    )
    expect(store.listChannels()).toHaveLength(153)

    tracked.reset()
    const second = await call(local, 'GET', '/channels')
    expect(tracked.counts).toEqual({
      projectDirectory: 1,
      channelsByKeyPrefix: 1,
      runningLeadTurns: 1,
      listChannels: 1,
      channelAgentsByChannel: 1,
    })
    expect(second.body).toEqual(first.body)

    tracked.reset()
    const third = await call(local, 'GET', '/channels')
    expect(JSON.stringify(third.body)).toBe(JSON.stringify(second.body))
    expect(tracked.counts).toEqual({
      projectDirectory: 1,
      channelsByKeyPrefix: 1,
      runningLeadTurns: 1,
      listChannels: 1,
      channelAgentsByChannel: 1,
    })
    expect(tracked.counts.insertProjectChannel).toBeUndefined()
  })

  test('read state and search reuse the same one-pass project snapshot', async () => {
    const { local, tracked } = fixture()
    // Warm the once-per-process waiting-turn read and project primary creation.
    await call(local, 'GET', '/channels')

    tracked.reset()
    const reads = await call(local, 'GET', '/read-state')
    const readsAgain = await call(local, 'GET', '/read-state')
    expect(reads.body.readState).toHaveLength(150)
    expect(reads.body.readState.map((entry: any) => entry.channelId)).not.toContain('foreign-ch')
    expect(reads.body.readState.map((entry: any) => entry.channelId)).not.toContain('malformed-ch')
    expect(JSON.stringify(readsAgain.body)).toBe(JSON.stringify(reads.body))
    expect(tracked.counts.projectDirectory).toBe(2)
    expect(tracked.counts.listChannels).toBe(2)
    expect(tracked.counts.channelReads).toBe(2)
    expect(tracked.counts.projectChannelBinding).toBeUndefined()
    expect(tracked.counts.projectChannelOwner).toBeUndefined()
    expect(tracked.counts.project).toBeUndefined()

    tracked.reset()
    const searched = await call(local, 'GET', '/search?q=Project')
    const hidden = await call(local, 'GET', '/search?q=Malformed')
    expect(searched.body.results.length).toBeGreaterThan(0)
    expect(searched.body.results.every((result: any) => result.label.startsWith('Project '))).toBe(
      true
    )
    expect(searched.body.results.map((result: any) => result.id)).not.toContain('foreign-ch')
    expect(hidden.body.results).toEqual([])
    expect(tracked.counts.projectDirectory).toBe(2)
    expect(tracked.counts.listChannels).toBe(2)
    expect(tracked.counts.projectChannelBinding).toBeUndefined()
  })
})
