import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  deriveContentKey,
  openContent,
  sealContent,
  type ContentSeal,
} from '@adea-ai/runtime-gateway-protocol/content-key'

import { ModelMetadataUnavailable } from '@adea-ai/api-client/model-projections'
import { createUnavailableVaultKeyStore } from '../shell/src/bun/boot-credential-store'
import { createInMemoryVaultKeyStore } from '../shell/src/dev-runtime/vault'
import { createCommandSurface } from '../shell/src/commands'
import { createDeviceLocalAgent } from '../shell/src/local-agent'
import { createLocalAgent } from '../shell/src/local-agent/service'
import { createBoundRoamPilotPort } from '../shell/src/local-agent/roam-pilot'
import type { DirectChoice } from '../shell/src/pi-device/direct-machines'
import {
  localAgentStorePath,
  openLocalAgentStore,
  LocalStoreConflict,
} from '../shell/src/local-agent/store'
import { signLocalKeyring } from '../shell/src/local-agent/host-session'
import {
  childCancelOf,
  childrenOf,
  childTargetOf,
  progressOf,
  recordLeadStep,
} from '../shell/src/local-agent/lead-record'
import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import { deriveLocalPiDevicePairing } from '../shell/src/pi-device/local-pairing'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'local-agent-'))
  dirs.push(dir)
  return dir
}

function agent(dataDir = tempDir(), credentialStore = createInMemoryVaultKeyStore()) {
  return createDeviceLocalAgent({ dataDir, credentialStore, host: () => undefined })
}

const WORKSPACE = 'wrk_personal'
const base = `/v1/workspaces/${WORKSPACE}`

async function call(
  local: ReturnType<typeof agent>,
  method: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string>
) {
  const answer = await local.request({
    method,
    path: `${base}${path}`,
    ...(headers ? { headers } : {}),
    ...(body === undefined ? {} : { body }),
  })
  if (!answer.handled) throw new Error(`unhandled ${method} ${path}`)
  return answer as { handled: true; status: number; body: any }
}

describe('the local conversation store', () => {
  test('keeps channels and messages across a reopen, in sequence order', () => {
    const path = join(tempDir(), 'c.sqlite')
    const first = openLocalAgentStore(path)
    const stamp = '2026-11-03T00:00:00.000Z'
    first.insertChannel({
      id: 'ch1',
      kind: 'direct_agent',
      title: 'Hello',
      agentId: 'agent',
      version: 1,
      lifecycleState: 'active',
      visibility: 'participants',
      sortOrder: 0,
      createdAt: stamp,
      updatedAt: stamp,
      idempotencyKey: null,
    })
    for (const id of ['m1', 'm2']) {
      first.appendMessage({
        id,
        channelId: 'ch1',
        sender: { kind: 'user', userId: 'u' },
        bodySealed: { ckv: 1, nonce: 'n', ciphertext: id },
        bodyStatus: null,
        mentions: [],
        replyToMessageId: null,
        threadRootMessageId: null,
        createdAt: stamp,
        updatedAt: stamp,
        idempotencyKey: null,
      } as never)
    }
    const second = openLocalAgentStore(path)
    expect(second.listChannels().map((channel) => channel.id)).toEqual(['ch1'])
    expect(second.listMessages('ch1', { limit: 10 }).messages.map((m) => m.id)).toEqual([
      'm1',
      'm2',
    ])
  })

  test('one damaged message leaves the rest of its conversation readable', async () => {
    const dataDir = tempDir()
    const local = agent(dataDir)
    const lead = (await call(local, 'GET', '/agents/lead')).body.lead
    const { channel } = (
      await call(local, 'POST', '/channels', { kind: 'direct_agent', agentId: lead.id })
    ).body
    for (const messageId of ['m-1', 'm-2', 'm-3', 'm-4'])
      await call(local, 'POST', `/channels/${channel.id}/messages`, {
        messageId,
        bodySealed: await local.content.seal(messageId, 'body', `text of ${messageId}`),
      })
    const file = new Database(localAgentStorePath(dataDir))
    file.exec("UPDATE messages SET body_sealed = substr(body_sealed, 1, 40) WHERE id = 'm-2'")
    file.exec("UPDATE messages SET sender = '{', mentions = '[' WHERE id = 'm-3'")
    file.close()

    for (const page of ['limit=10', 'limit=10&tail=true']) {
      const listed = await call(local, 'GET', `/channels/${channel.id}/messages?${page}`)
      expect(listed.body.messages.map((message: { id: string }) => message.id)).toEqual([
        'm-1',
        'm-2',
        'm-3',
        'm-4',
      ])
      expect(listed.body.messages[1].bodySealed).toBeUndefined()
      expect(await local.content.open(listed.body.messages[2].bodySealed)).toBe('text of m-3')
    }
    expect((await call(local, 'GET', '/read-state')).status).toBe(200)
    // The damaged one can still be deleted.
    const deleted = await call(local, 'DELETE', '/messages/m-2', undefined, { 'if-match': '1' })
    expect(deleted.body.message).toMatchObject({ id: 'm-2', deleted: true })
  })

  test('a message whose turn could not be saved is not kept without it, so a retry runs it', async () => {
    const seed = new Uint8Array(32).fill(18)
    const identity = derivePiDeviceIdentity(seed)
    const store = openLocalAgentStore(join(tempDir(), 'turn.sqlite'))
    const local = createLocalAgent({
      store,
      scope: () => ({ identity, pairing: deriveLocalPiDevicePairing(seed, identity) }),
      host: () => undefined,
    })
    const lead = (await call(local, 'GET', '/agents/lead')).body.lead
    const { channel } = (
      await call(local, 'POST', '/channels', { kind: 'direct_agent', agentId: lead.id })
    ).body
    const body = {
      messageId: 'turn-1',
      bodySealed: await local.content.seal('turn-1', 'prompt', 'do it'),
      leadTurn: true,
    }
    const send = () =>
      call(local, 'POST', `/channels/${channel.id}/messages`, body, { 'idempotency-key': 'k-1' })
    // Another process holds the write lock too long, or the app stops here.
    const insertLeadTurn = store.insertLeadTurn
    store.insertLeadTurn = () => {
      throw new Error('database is locked')
    }
    await expect(send()).rejects.toThrow('database is locked')
    store.insertLeadTurn = insertLeadTurn

    const retried = await send()
    expect(retried.body.leadTurn?.intentId).toBe('turn-1')
    const latest = await call(local, 'GET', `/channels/${channel.id}/lead-turn`)
    expect(latest.body.leadTurn?.messageId).toBe('turn-1')
  })

  test('refuses an edit made against a stale version', () => {
    const store = openLocalAgentStore(join(tempDir(), 'c.sqlite'))
    expect(() => store.editMessage('missing', 1, {} as never, '2026-11-03T00:00:00.000Z')).toThrow(
      LocalStoreConflict
    )
  })
})

describe('one damaged record in the store', () => {
  /** Two conversations with a turn each, and one JSON column of one row cut short or `left`. */
  async function damaged(table: string, column: string, where = '1', left?: string) {
    const dataDir = tempDir()
    const scope = { accountId: 'owner', workspaceId: WORKSPACE, runtimeNodeId: 'node' }
    const local = createDeviceLocalAgent({
      dataDir,
      credentialStore: createInMemoryVaultKeyStore(),
      host: () => undefined,
      authorizeProjects: async () => () => {},
      authorizeProjectConversations: async () => ({ scope, assertCurrent() {} }),
    })
    const lead = (await call(local, 'GET', '/agents/lead')).body.lead
    for (const name of ['First', 'Second'])
      await call(local, 'POST', '/projects', { name, iconKey: 'folder' })
    const channel = (
      await call(local, 'POST', '/channels', { kind: 'direct_agent', agentId: lead.id })
    ).body.channel
    for (const id of ['one', 'two', 'three'])
      await call(local, 'POST', `/channels/${channel.id}/messages`, {
        messageId: id,
        bodySealed: await local.content.seal(id, 'prompt', `say ${id}`),
        leadTurn: true,
      })
    await call(local, 'GET', '/channels')
    const db = new Database(localAgentStorePath(dataDir))
    const { value } = db
      .query(`SELECT ${column} AS value FROM ${table} WHERE ${where} ORDER BY rowid`)
      .get() as { value: string }
    const cut = left ?? value.slice(0, -1)
    db.query(
      `UPDATE ${table} SET ${column} = ? WHERE rowid = (SELECT rowid FROM ${table} WHERE ${where} ORDER BY rowid LIMIT 1)`
    ).run(cut)
    return {
      get: async (path: string) => {
        const answer = await call(local, 'GET', path)
        expect(answer.status).toBe(200)
        return answer.body
      },
      channel,
      /** The row is as it was found: nothing wrote over it. */
      kept: () => {
        const found = db
          .query(`SELECT ${column} AS value FROM ${table} WHERE ${column} = ?`)
          .all(cut)
        db.close()
        expect(found).toHaveLength(1)
      },
    }
  }

  test.each(['body_sealed', 'sender', 'mentions'])(
    "a message's %s never hides the conversation around it",
    async (column) => {
      const { get, channel, kept } = await damaged('messages', column, "id = 'two'")
      const { messages } = await get(`/channels/${channel.id}/messages`)
      expect(messages.map((message: any) => message.id)).toEqual(['one', 'two', 'three'])
      expect(messages.map((message: any) => Boolean(message.bodySealed))).toEqual([
        true,
        column !== 'body_sealed',
        true,
      ])
      expect((await get('/read-state')).readState).toHaveLength(3)
      kept()
    }
  )

  test('a turn stays listed as one whose outcome is unknown, beside the others', async () => {
    const { get, channel, kept } = await damaged('lead_turns', 'status', "message_id = 'two'")
    const { leadTurns } = await get(`/channels/${channel.id}/lead-turns`)
    expect(leadTurns.map((turn: any) => [turn.messageId, turn.state])).toEqual([
      ['three', 'blocked'],
      ['two', 'unknown'],
      ['one', 'blocked'],
    ])
    kept()
  })

  test.each(['{}', '7', 'null', '{"scope":null}'])(
    'a record that parses as something else, %s, is as harmless as one that does not',
    async (left) => {
      for (const [table, column] of [
        ['projects', 'summary'],
        ['project_channel_bindings', 'binding'],
        ['messages', 'sender'],
      ] as const) {
        const { get, channel, kept } = await damaged(table, column, '1', left)
        expect(await get('/projects')).toHaveLength(2)
        expect(await get('/channels')).toHaveLength(table === 'project_channel_bindings' ? 2 : 3)
        const { messages } = await get(`/channels/${channel.id}/messages`)
        expect(messages.map((message: any) => typeof message.sender.kind)).toEqual([
          'string',
          'string',
          'string',
        ])
        kept()
      }
    }
  )

  test('a project keeps its place and its conversations, and the others keep their names', async () => {
    const { get, kept } = await damaged('projects', 'summary')
    const names = (await get('/projects')).map((project: any) => project.name)
    expect(names).toHaveLength(2)
    expect(names).toContain('Second')
    expect(names.join()).toContain('Local project ')
    expect(await get('/channels')).toHaveLength(3)
    kept()
  })

  test('a project conversation whose owner cannot be read opens for nobody, and alone', async () => {
    const { get, kept } = await damaged('project_channel_bindings', 'binding')
    expect((await get('/channels')).map((channel: any) => channel.kind).toSorted()).toEqual([
      'direct_agent',
      'project',
    ])
    kept()
  })
})

test('every Roam request is answered on this machine, as off while Roam is not in use', async () => {
  const local = agent()
  for (const path of [
    `${base}/roam/call`,
    `${base}/%72oam/watch`,
    `${base}/roam`,
    `${base}/roam/a/b`,
  ])
    expect(await local.request({ method: 'POST', path, body: {} })).toMatchObject({
      handled: true,
      body: { error: {} },
    })
  expect(
    await local.request({ method: 'POST', path: `${base}/roam/call`, body: { id: '1', op: 'a.b' } })
  ).toEqual({ handled: true, status: 200, body: { error: { code: 'off' } } })
})

describe('the reserved Roam pilot route', () => {
  test('is unavailable by default and never falls through to a legacy or hosted request', async () => {
    const local = agent()
    const unavailable = {
      handled: true,
      status: 503,
      body: { code: 'workspace_unavailable' },
    }
    for (const path of [
      `${base}/roam-pilot/sessions`,
      `${base}/roam-pilot/../channels`,
      `${base}/%72oam-pilot/sessions`,
      `${base}/%72oam-pilot/../channels`,
      `${base}/roam-pilot%2Fsessions`,
    ]) {
      expect(await local.request({ method: 'GET', path })).toEqual(unavailable)
    }
    expect(await local.request({ method: 'POST', path: `${base}/roam-pilot/session` })).toEqual(
      unavailable
    )
    expect(await call(local, 'GET', '/channels')).toMatchObject({ status: 200 })
    expect(await local.request({ method: 'GET', path: '/v1/me' })).toEqual({ handled: false })
  })

  test('only an explicitly bound local reader can serve the two read routes', async () => {
    const scope = {
      accountId: 'fixture-account',
      workspaceId: WORKSPACE,
      runtimeNodeId: 'fixture-runtime',
    }
    const host = { instanceId: 'fixture-host', generation: 'one', port: 12345, scope }
    const person = { personId: 'fixture-person', signInId: 'fixture-sign-in', owner: false }
    let active = true
    let nativeCalls = 0
    const pilot = createBoundRoamPilotPort({
      enabled: () => active,
      workspaceId: WORKSPACE,
      currentScope: () => scope,
      currentMapping: () => ({
        instanceId: host.instanceId,
        scope,
        nativeWorkspaceId: 'fixture-workspace',
        revision: 'one',
      }),
      identity: {
        read: async (signal, read) => {
          const result = await read(host, 'fixture-credential', signal)
          return result ? { kind: 'available', value: result.value } : { kind: 'unavailable' }
        },
      },
      discover: async (_port, _credential, under) => {
        expect(under).toBe('fixture-workspace')
        nativeCalls++
        return { identity: person, value: { kind: 'sessions', value: ['example-session'] } }
      },
      readSelected: async () => {
        nativeCalls++
        return { identity: person, value: { kind: 'page', value: { entries: [] } } }
      },
    })
    const local = createDeviceLocalAgent({
      dataDir: tempDir(),
      credentialStore: createInMemoryVaultKeyStore(),
      host: () => undefined,
      roamPilot: pilot,
    })
    expect(await call(local, 'GET', '/roam-pilot/sessions')).toMatchObject({
      status: 200,
      body: ['example-session'],
    })
    expect(
      await call(local, 'GET', '/roam-pilot/session?session=example-session&query=%7B%7D')
    ).toMatchObject({ status: 200, body: { entries: [] } })
    expect((await call(local, 'GET', '/roam-pilot?query=%7B%7D')).status).toBe(503)
    expect((await call(local, 'POST', '/roam-pilot/session', {})).status).toBe(503)
    active = false
    expect((await call(local, 'GET', '/roam-pilot/sessions')).status).toBe(503)
    expect(nativeCalls).toBe(2)
    expect(await call(local, 'GET', '/channels')).toMatchObject({ status: 200 })
  })
})

describe('the local agent routes', () => {
  test('leaves a route outside a workspace, and one it does not own, to Adea', async () => {
    const local = agent()
    expect(await local.request({ method: 'GET', path: '/v1/me' })).toEqual({ handled: false })
    expect(await local.request({ method: 'GET', path: `${base}/billing/portal` })).toEqual({
      handled: false,
    })
  })

  test('lists an empty board and no artifacts instead of asking Adea', async () => {
    const local = agent()
    expect(await call(local, 'GET', '/tasks')).toMatchObject({ status: 200, body: [] })
    expect(await call(local, 'GET', '/artifacts')).toMatchObject({ status: 200, body: [] })
    for (const query of ['limit=200', 'before=older', 'ids=missing']) {
      expect(await call(local, 'GET', `/artifacts?${query}`)).toMatchObject({
        status: 200,
        body: { artifacts: [] },
      })
    }
    // An artifact write is not the machine's to answer.
    expect(await local.request({ method: 'POST', path: `${base}/artifacts`, body: {} })).toEqual({
      handled: false,
    })
  })

  test('keeps the task board on this machine, signed out', async () => {
    const local = agent()
    const create = (key: string, body: unknown) =>
      call(local, 'POST', '/tasks', body, { 'idempotency-key': key })
    // A task needs a title and an objective, as on Adea.
    expect((await create('k0', { title: 'Untitled' })).status).toBe(400)
    const created = await create('k1', {
      title: 'Fix the login page',
      objective: 'The page loads and signs in.',
      priority: 'high',
      kind: 'bug',
    })
    expect(created.status).toBe(201)
    const task = created.body.task
    expect(task).toMatchObject({
      title: 'Fix the login page',
      lifecycleState: 'created',
      priority: 'high',
      kind: 'bug',
      version: 1,
      workspaceId: WORKSPACE,
    })
    // A retry with the same key converges on the first task.
    expect((await create('k1', { title: 'Other', objective: 'x' })).body.task.id).toBe(task.id)
    expect((await call(local, 'GET', '/tasks')).body.map((t: { id: string }) => t.id)).toEqual([
      task.id,
    ])
    const command = (action: string, version: number, body: unknown = {}) =>
      call(local, 'POST', `/tasks/${task.id}/${action}`, body, { 'if-match': String(version) })
    // Writes name the version they read.
    expect((await call(local, 'POST', `/tasks/${task.id}/queue`, {})).status).toBe(428)
    expect((await command('queue', 1)).body.task).toMatchObject({
      lifecycleState: 'queued',
      version: 2,
    })
    expect((await command('start', 1)).status).toBe(409)
    // The lifecycle is Adea's: a queued task cannot go back to review without starting.
    expect((await command('review', 2)).status).toBe(409)
    expect((await command('start', 2)).body.task.lifecycleState).toBe('in_progress')
    const lead = (await call(local, 'GET', '/agents/lead')).body.lead
    expect((await command('assign', 3, { agentId: lead.id })).body.task.agentId).toBe(lead.id)
    expect((await command('assign', 4, { agentId: crypto.randomUUID() })).status).toBe(400)
    const edited = await call(
      local,
      'PATCH',
      `/tasks/${task.id}`,
      { title: 'Fix sign-in' },
      { 'if-match': '4' }
    )
    expect(edited.body.task).toMatchObject({ title: 'Fix sign-in', version: 5 })
    expect((await command('review', 5)).body.task.lifecycleState).toBe('in_review')
    expect((await command('complete', 6)).body.task.lifecycleState).toBe('completed')
    // Reopen (adea#444): a finished task goes back to review; a done one is never re-queued.
    expect((await command('queue', 7)).status).toBe(409)
    expect((await command('review', 7)).body.task.lifecycleState).toBe('in_review')
    expect((await command('cancel', 8)).body.task.lifecycleState).toBe('cancelled')
    expect((await command('queue', 9)).body.task.lifecycleState).toBe('queued')
    expect((await command('complete', 10)).body.task.lifecycleState).toBe('completed')
    expect((await command('archive', 11)).body.task.lifecycleState).toBe('archived')
    expect((await call(local, 'GET', '/tasks')).body).toEqual([])
  })

  test('answers a retried task write as it did, and only that write', async () => {
    const local = agent()
    const task = (
      await call(
        local,
        'POST',
        '/tasks',
        { title: 'Run it', objective: 'Run it' },
        { 'idempotency-key': 'r0' }
      )
    ).body.task as { id: string }
    const keyed = (action: string, version: number, key: string) =>
      call(
        local,
        'POST',
        `/tasks/${task.id}/${action}`,
        {},
        { 'if-match': String(version), 'idempotency-key': key }
      )
    expect((await keyed('queue', 1, 'q1')).body.task.version).toBe(2)
    const started = await keyed('start', 2, 's1')
    expect(started.body.task).toMatchObject({ lifecycleState: 'in_progress', version: 3 })
    // The start's response was lost: the same command gets the same answer, not a conflict.
    const replayed = await keyed('start', 2, 's1')
    expect(replayed.status).toBe(200)
    expect(replayed.body.task).toEqual(started.body.task)
    // Another start (a person's, with its own key) on the old version is still refused,
    // and a key reused for another write is a conflict.
    expect((await keyed('start', 2, 's2')).status).toBe(409)
    expect((await keyed('review', 3, 's1')).body).toEqual({ code: 'idempotency_conflict' })
    expect((await keyed('review', 3, 'v1')).body.task.lifecycleState).toBe('in_review')
  })

  test('refuses a task dependency cycle', async () => {
    const local = agent()
    const make = async (key: string) =>
      (
        await call(
          local,
          'POST',
          '/tasks',
          { title: key, objective: key },
          {
            'idempotency-key': key,
          }
        )
      ).body.task as { id: string; version: number }
    const first = await make('a')
    const second = await make('b')
    const depend = (task: { id: string }, version: number, dependencyIds: string[]) =>
      call(
        local,
        'POST',
        `/tasks/${task.id}/dependencies`,
        { dependencyIds },
        {
          'if-match': String(version),
        }
      )
    expect((await depend(second, 1, [first.id])).status).toBe(200)
    expect((await depend(first, 1, [second.id])).status).toBe(409)
    expect((await depend(first, 1, [first.id])).status).toBe(409)
  })

  test('a task names the archived task it depends on wherever it is read', async () => {
    const local = agent()
    const make = async (key: string, dependencyIds: string[] = []) =>
      (
        await call(
          local,
          'POST',
          '/tasks',
          { title: key, objective: key, dependencyIds },
          { 'idempotency-key': key }
        )
      ).body.task
    const first = await make('first')
    const open = await make('open')
    const waiting = await make('waiting', [first.id, open.id])
    expect(waiting.archivedDependencyIds).toBeUndefined()
    const post = (id: string, action: string, version: number) =>
      call(local, 'POST', `/tasks/${id}/${action}`, {}, { 'if-match': String(version) })
    expect((await post(first.id, 'archive', 1)).status).toBe(200)

    const named = { id: waiting.id, archivedDependencyIds: [first.id] }
    const listed = (tasks: { id: string }[]) => tasks.find((task) => task.id === waiting.id)
    expect(listed((await call(local, 'GET', '/tasks')).body)).toMatchObject(named)
    expect(listed((await call(local, 'GET', '')).body.tasks)).toMatchObject(named)
    expect((await call(local, 'GET', `/tasks/${waiting.id}`)).body.task).toMatchObject(named)
    expect((await post(waiting.id, 'queue', 1)).body.task).toMatchObject(named)
  })

  test('creates one conversation per idempotency key, with no account', async () => {
    const local = agent()
    const lead = (await call(local, 'GET', '/agents/lead')).body.lead
    const make = (key: string) =>
      call(
        local,
        'POST',
        '/channels',
        { kind: 'direct_agent', agentId: lead.id, title: 'Plan' },
        { 'idempotency-key': key }
      )
    const first = await make('k1')
    expect(first.status).toBe(201)
    const again = await make('k1')
    expect(again.status).toBe(200)
    expect(again.body.channel.id).toBe(first.body.channel.id)
    const list = await call(local, 'GET', '/channels')
    expect(list.body).toHaveLength(1)
  })

  test("a new group signed out holds this machine's agents, and nobody else (M27, #388)", async () => {
    const local = agent()
    const lead = (await call(local, 'GET', '/agents/lead')).body.lead
    const make = (key: string, selection?: unknown) =>
      call(
        local,
        'POST',
        '/channels',
        { kind: 'group', title: 'Weekend plan', ...(selection === undefined ? {} : { selection }) },
        { 'Idempotency-Key': key }
      )
    // A group needs an agent: one with nobody to answer is refused.
    expect((await make('g1', { agents: [], humans: [] })).status).toBe(400)
    expect((await make('g3')).status).toBe(400)
    const withLead = await make('g2', {
      agents: [{ agentId: lead.id, workspaceId: WORKSPACE }],
      humans: [],
    })
    expect(withLead.status).toBe(201)
    expect(withLead.body.channel).toMatchObject({ kind: 'group', title: 'Weekend plan' })
    expect(
      (
        await make('g2', {
          agents: [{ agentId: lead.id, workspaceId: WORKSPACE }],
          humans: [],
        })
      ).body.channel.id
    ).toBe(withLead.body.channel.id)
    // Nobody else exists on this machine: a person or another Agent is refused, nothing is made.
    const refused = await make('g4', {
      agents: [{ agentId: 'agt_elsewhere', workspaceId: WORKSPACE }],
      humans: ['usr_someone'],
    })
    expect(refused).toMatchObject({ status: 400, body: { code: 'group_grant_rejected' } })
    expect(refused.body.rejections).toEqual([
      { participant: { kind: 'user', userId: 'usr_someone' }, reason: 'participant_cross_tenant' },
      { participant: { kind: 'agent', agentId: 'agt_elsewhere' }, reason: 'agent_unknown' },
    ])
    expect(
      (
        await call(local, 'POST', '/channels', {
          kind: 'group',
          title: 'No key',
          selection: { agents: [{ agentId: lead.id, workspaceId: WORKSPACE }], humans: [] },
        })
      ).status
    ).toBe(400)
    expect((await call(local, 'GET', '/channels')).body).toHaveLength(1)
  })

  test('only stores a message that arrives sealed, and never plaintext', async () => {
    const local = agent()
    const lead = (await call(local, 'GET', '/agents/lead')).body.lead
    const channel = (
      await call(local, 'POST', '/channels', { kind: 'direct_agent', agentId: lead.id })
    ).body.channel
    const plain = await call(local, 'POST', `/channels/${channel.id}/messages`, {
      messageId: 'msg-1',
      body: 'secret words',
    })
    expect(plain.status).toBe(400)
    expect(plain.body.code).toBe('body_must_be_sealed')

    const bodySealed = await local.content.seal('msg-1', 'body', 'secret words')
    const stored = await call(local, 'POST', `/channels/${channel.id}/messages`, {
      messageId: 'msg-1',
      bodySealed,
    })
    expect(stored.status).toBe(201)
    expect(JSON.stringify(stored.body)).not.toContain('secret words')
    const listed = await call(local, 'GET', `/channels/${channel.id}/messages?limit=10`)
    expect(listed.body.messages).toHaveLength(1)
    const opened = await local.content.open(listed.body.messages[0].bodySealed)
    expect(opened).toBe('secret words')
  })

  test('opens the same conversations after a restart from the same device seed', async () => {
    const dataDir = tempDir()
    const vault = createInMemoryVaultKeyStore()
    const first = agent(dataDir, vault)
    const lead = (await call(first, 'GET', '/agents/lead')).body.lead
    const channel = (
      await call(first, 'POST', '/channels', { kind: 'direct_agent', agentId: lead.id })
    ).body.channel
    const sealed = await first.content.seal('msg-2', 'body', 'kept')
    await call(first, 'POST', `/channels/${channel.id}/messages`, {
      messageId: 'msg-2',
      bodySealed: sealed,
    })
    const second = agent(dataDir, vault)
    const listed = await call(second, 'GET', `/channels/${channel.id}/messages?limit=10`)
    expect(await second.content.open(listed.body.messages[0].bodySealed)).toBe('kept')
  })

  test('a turn with no running host is blocked with a reason, not lost', async () => {
    const local = agent()
    const lead = (await call(local, 'GET', '/agents/lead')).body.lead
    const channel = (
      await call(local, 'POST', '/channels', { kind: 'direct_agent', agentId: lead.id })
    ).body.channel
    const prompt = await local.content.seal('turn-1', 'prompt', 'do it')
    const posted = await call(local, 'POST', `/channels/${channel.id}/messages`, {
      messageId: 'turn-1',
      bodySealed: prompt,
      leadTurn: true,
    })
    expect(posted.status).toBe(201)
    expect(posted.body.leadTurn.intentId).toBe('turn-1')
    const status = await call(local, 'GET', `/channels/${channel.id}/lead-turn`)
    expect(status.body.leadTurn.messageId).toBe('turn-1')
    expect(local.available()).toBe(false)
    expect(await local.invoke('turns', 'queued', [])).toBe(false)
  })

  test('binds task projection only to the native application workspace at turn admission', async () => {
    const app = 'f28f4aeb-1ff9-4ac2-aedc-1cb605d23846'
    const other = 'd59168ce-e7e6-4808-82a3-ebecb9fb14be'
    let ownedWorkspace: string | undefined = app
    const seed = new Uint8Array(32).fill(17)
    const identity = derivePiDeviceIdentity(seed)
    const pairing = deriveLocalPiDevicePairing(seed, identity)
    const storePath = join(tempDir(), 'scope.sqlite')
    const store = openLocalAgentStore(storePath)
    const local = createLocalAgent({
      store,
      scope: () => ({ identity, pairing }),
      host: () => undefined,
      trustedTaskWorkspaceId: () => ownedWorkspace,
    })
    const lead = (await call(local, 'GET', '/agents/lead')).body.lead
    const channel = (
      await call(local, 'POST', '/channels', { kind: 'direct_agent', agentId: lead.id })
    ).body.channel
    const send = async (workspace: string, messageId: string) =>
      local.request({
        method: 'POST',
        path: `/v1/workspaces/${workspace}/channels/${channel.id}/messages`,
        body: {
          messageId,
          bodySealed: await local.content.seal(messageId, 'prompt', 'Plan the ferry research'),
          leadTurn: true,
          taskWorkspaceId: other,
        },
      })

    expect(await send(app, 'trusted-app')).toMatchObject({ status: 201 })
    expect(store.leadTurn('trusted-app')?.requested).toMatchObject({
      taskWorkspaceId: app,
      taskWorkspaceOwnerId: pairing.relay.principalId,
    })
    expect(await send(other, 'unrelated')).toMatchObject({ status: 201 })
    expect(store.leadTurn('unrelated')?.requested?.taskWorkspaceId).toBeUndefined()

    ownedWorkspace = other
    expect(store.leadTurn('trusted-app')?.requested?.taskWorkspaceId).toBe(app)
    expect(await send(app, 'switched')).toMatchObject({ status: 201 })
    expect(store.leadTurn('switched')?.requested?.taskWorkspaceId).toBeUndefined()

    ownedWorkspace = undefined
    expect(await send(app, 'no-mapping')).toMatchObject({ status: 201 })
    expect(store.leadTurn('no-mapping')?.requested?.taskWorkspaceId).toBeUndefined()
    store.close()

    const reopened = openLocalAgentStore(storePath)
    try {
      expect(reopened.leadTurn('trusted-app')?.requested?.taskWorkspaceId).toBe(app)
      expect(reopened.leadTurn('switched')?.requested?.taskWorkspaceId).toBeUndefined()
    } finally {
      reopened.close()
    }
  })

  test('a lead turn keeps the payer picked for it, and refuses a malformed one or a topic in a project', async () => {
    const local = agent()
    const lead = (await call(local, 'GET', '/agents/lead')).body.lead
    const channel = (
      await call(local, 'POST', '/channels', { kind: 'direct_agent', agentId: lead.id })
    ).body.channel
    const prompt = await local.content.seal('turn-p', 'prompt', 'pay with my key')
    for (const requestedPayer of [{ fundingSource: 'card' }, { fundingSource: 'byo_api', x: 1 }]) {
      const refused = await call(local, 'POST', `/channels/${channel.id}/messages`, {
        messageId: 'turn-p',
        bodySealed: prompt,
        leadTurn: true,
        requestedPayer,
      })
      expect(refused.status).toBe(400)
    }
    const posted = await call(local, 'POST', `/channels/${channel.id}/messages`, {
      messageId: 'turn-p',
      bodySealed: prompt,
      leadTurn: true,
      requestedPayer: { fundingSource: 'byo_api' },
    })
    expect(posted.status).toBe(201)
    const topic = await call(local, 'POST', '/channels', {
      kind: 'direct_agent',
      agentId: lead.id,
      mode: 'new_topic',
      projectId: crypto.randomUUID(),
      title: 'In a project',
    })
    expect(topic.status).toBe(400)
    expect(topic.body.code).toBe('project_topic_unavailable')
  })

  test('a lead turn sent again while the first send still waits is the same message and turn', async () => {
    const local = agent()
    const lead = (await call(local, 'GET', '/agents/lead')).body.lead
    const channel = (
      await call(local, 'POST', '/channels', { kind: 'direct_agent', agentId: lead.id })
    ).body.channel
    const seal = (messageId: string) => local.content.seal(messageId, 'prompt', 'plan the launch')
    for (const [first, second] of [
      ['turn-a', 'turn-a'],
      ['turn-b', 'turn-b2'],
    ] as const) {
      const sends = [
        { messageId: first, bodySealed: await seal(first), leadTurn: true },
        { messageId: second, bodySealed: await seal(second), leadTurn: true },
      ]
      const answers = await Promise.all(
        sends.map((body) =>
          call(local, 'POST', `/channels/${channel.id}/messages`, body, {
            'idempotency-key': first,
          })
        )
      )
      expect(answers.map((answer) => answer.status).toSorted()).toEqual([200, 201])
      expect(answers[0]!.body.leadTurn.intentId).toBe(answers[1]!.body.leadTurn.intentId)
    }
    const listed = await call(local, 'GET', `/channels/${channel.id}/messages`)
    expect(listed.body.messages).toHaveLength(2)
  })

  test('a lead turn retried with the same key but a changed or omitted payer is a conflict', async () => {
    const local = agent()
    const lead = (await call(local, 'GET', '/agents/lead')).body.lead
    const channel = (
      await call(local, 'POST', '/channels', { kind: 'direct_agent', agentId: lead.id })
    ).body.channel
    const prompt = await local.content.seal('turn-k', 'prompt', 'pay with my key')
    const post = (requestedPayer?: { fundingSource: string }) =>
      call(
        local,
        'POST',
        `/channels/${channel.id}/messages`,
        {
          messageId: 'turn-k',
          bodySealed: prompt,
          leadTurn: true,
          ...(requestedPayer ? { requestedPayer } : {}),
        },
        { 'idempotency-key': 'turn-key' }
      )
    const first = await post({ fundingSource: 'byo_api' })
    expect(first.status).toBe(201)
    // In Adea's words, by which the composer knows that the message did arrive.
    const conflict = {
      code: 'conversation_conflict',
      message: 'Lead turn model selection conflict',
    }
    const changed = await post({ fundingSource: 'hq_managed' })
    expect(changed.status).toBe(409)
    expect(changed.body).toEqual(conflict)
    const omitted = await post()
    expect(omitted.status).toBe(409)
    expect(omitted.body).toEqual(conflict)
    // A malformed payer is refused before the retained receipt is consulted.
    const malformed = await post({ fundingSource: 'card' })
    expect(malformed.status).toBe(400)
    const same = await post({ fundingSource: 'byo_api' })
    expect(same.status).toBe(200)
    expect(same.body.leadTurn.intentId).toBe(first.body.leadTurn.intentId)
  })

  test('a lead turn first sent without a payer conflicts when retried with one', async () => {
    const local = agent()
    const lead = (await call(local, 'GET', '/agents/lead')).body.lead
    const channel = (
      await call(local, 'POST', '/channels', { kind: 'direct_agent', agentId: lead.id })
    ).body.channel
    const prompt = await local.content.seal('turn-n', 'prompt', 'no payer')
    const post = (requestedPayer?: { fundingSource: string }) =>
      call(
        local,
        'POST',
        `/channels/${channel.id}/messages`,
        {
          messageId: 'turn-n',
          bodySealed: prompt,
          leadTurn: true,
          ...(requestedPayer ? { requestedPayer } : {}),
        },
        { 'idempotency-key': 'turn-none' }
      )
    expect((await post()).status).toBe(201)
    expect((await post({ fundingSource: 'byo_api' })).status).toBe(409)
    expect((await post()).status).toBe(200)
  })

  test('the webview names only driver methods, never an inherited member or a helper', async () => {
    const local = agent()
    for (const [area, method, args] of [
      ['turns', 'constructor', []],
      ['turns', '__defineGetter__', ['x', () => 1]],
      ['turns', 'toString', []],
      ['models', 'constructor', ['wrk_personal']],
      ['models', 'hasOwnProperty', ['wrk_personal', 'x']],
    ] as const)
      // Refused as a bad request before any host is asked (no host runs here: that would be 503).
      await expect(local.invoke(area, method, [...args])).rejects.toMatchObject({ status: 400 })
    // A real method still reaches the (absent) host.
    await expect(local.invoke('turns', 'status', ['turn-1', {}])).rejects.toMatchObject({
      status: 503,
    })
  })

  test('answers a repeated post with the same message', async () => {
    const local = agent()
    const lead = (await call(local, 'GET', '/agents/lead')).body.lead
    const channel = (
      await call(local, 'POST', '/channels', { kind: 'direct_agent', agentId: lead.id })
    ).body.channel
    const sealed = await local.content.seal('dup-1', 'body', 'once')
    const post = () =>
      call(
        local,
        'POST',
        `/channels/${channel.id}/messages`,
        { messageId: 'dup-1', bodySealed: sealed },
        { 'idempotency-key': 'same' }
      )
    const first = await post()
    const second = await post()
    expect(second.body.message.id).toBe(first.body.message.id)
    const listed = await call(local, 'GET', `/channels/${channel.id}/messages?limit=10`)
    expect(listed.body.messages).toHaveLength(1)
  })

  test('a key used again for another text is a conflict, not the first message', async () => {
    const local = agent()
    const lead = (await call(local, 'GET', '/agents/lead')).body.lead
    const { channel } = (
      await call(local, 'POST', '/channels', { kind: 'direct_agent', agentId: lead.id })
    ).body
    const post = async (messageId: string, text: string) =>
      call(
        local,
        'POST',
        `/channels/${channel.id}/messages`,
        { messageId, bodySealed: await local.content.seal(messageId, 'body', text) },
        { 'idempotency-key': 'same' }
      )
    expect((await post('one', 'first')).status).toBe(201)
    // A reloaded window seals the same text again under a new id: still the same message.
    expect(await post('two', 'first')).toMatchObject({
      status: 200,
      body: { message: { id: 'one' } },
    })
    expect(await post('three', 'second')).toMatchObject({
      status: 409,
      body: { code: 'conversation_conflict' },
    })
  })

  test('a send that stops half way keeps neither the message nor its turn, and a retry sends both', async () => {
    const dataDir = tempDir()
    const local = agent(dataDir)
    const lead = (await call(local, 'GET', '/agents/lead')).body.lead
    const channel = (
      await call(local, 'POST', '/channels', { kind: 'direct_agent', agentId: lead.id })
    ).body.channel
    const post = async () =>
      call(
        local,
        'POST',
        `/channels/${channel.id}/messages`,
        {
          messageId: 'ask-1',
          bodySealed: await local.content.seal('ask-1', 'prompt', 'hello'),
          leadTurn: true,
        },
        { 'idempotency-key': 'ask' }
      )
    const disk = new Database(localAgentStorePath(dataDir))
    disk.exec(
      "CREATE TRIGGER full BEFORE INSERT ON lead_turns BEGIN SELECT RAISE(FAIL, 'disk is full'); END"
    )
    await expect(post()).rejects.toThrow('disk is full')
    expect(disk.query('SELECT id FROM messages').all()).toEqual([])
    disk.exec('DROP TRIGGER full')
    disk.close()
    expect(await post()).toMatchObject({
      status: 201,
      body: { message: { id: 'ask-1' }, leadTurn: { messageId: 'ask-1' } },
    })
  })

  test("Octy's brief and suggestions (adea#446): one product message per occurrence, never twice", async () => {
    const local = agent()
    const lead = (await call(local, 'GET', '/agents/lead')).body.lead
    const channel = (
      await call(local, 'POST', '/channels', { kind: 'direct_agent', agentId: lead.id })
    ).body.channel
    const post = async (messageId: string, proactive: unknown, key: string) =>
      call(
        local,
        'POST',
        `/channels/${channel.id}/messages`,
        {
          messageId,
          bodySealed: await local.content.seal(messageId, 'body', 'Three things need you.'),
          proactive,
        },
        { 'idempotency-key': key }
      )
    const brief = await post(
      'brief-1',
      { kind: 'brief', key: '2026-12-19' },
      'octy-brief:2026-12-19'
    )
    expect(brief.status).toBe(201)
    expect(brief.body.message.sender).toEqual({ kind: 'system', systemId: 'octy.brief' })
    // The same morning again, from a retry or a second pass: the same message.
    const again = await post(
      'brief-2',
      { kind: 'brief', key: '2026-12-19' },
      'octy-brief:2026-12-19'
    )
    expect(again.body.message.id).toBe(brief.body.message.id)
    // A key that does not name the occurrence, or an unknown kind, is refused.
    expect((await post('brief-3', { kind: 'brief', key: '2026-12-20' }, 'other')).status).toBe(400)
    expect((await post('brief-4', { kind: 'memo', key: 'x' }, 'octy-memo:x')).status).toBe(400)
    // A dismissed (deleted) suggestion is never posted again for the same source.
    const suggested = await post(
      'sug-1',
      { kind: 'suggestion', key: 's-1a2b3c4d' },
      'octy-suggestion:s-1a2b3c4d'
    )
    await call(local, 'DELETE', `/messages/${suggested.body.message.id}`, undefined, {
      'if-match': String(suggested.body.message.version),
    })
    const back = await post(
      'sug-2',
      { kind: 'suggestion', key: 's-1a2b3c4d' },
      'octy-suggestion:s-1a2b3c4d'
    )
    expect(back.body.message.id).toBe(suggested.body.message.id)
    expect(back.body.message.deleted).toBe(true)
  })
})

describe('recording a lead turn from the host answers', () => {
  const now = () => '2026-11-03T00:00:00.000Z'
  const answer = (operation: string, status: number, body: unknown, targetDeviceId = 'dev') => ({
    operation,
    plaintext: Buffer.from(JSON.stringify({ status, body })).toString('base64url'),
    result: { targetDeviceId },
  })
  const current = {
    schemaVersion: 'adea-lead-turn/v1',
    intentId: 'i',
    messageId: 'i',
    state: 'blocked',
    availability: 'available',
  } as never

  test('reads a model that is not ready as the product reason', () => {
    const next = recordLeadStep(
      'prepare',
      current,
      [
        answer('pi-durable.lead.prepare', 503, {
          error: { code: 'PI_LEAD_MODEL_NOT_READY', details: { reasonCode: 'no_model' } },
        }),
      ] as never,
      { now, publish: () => 'never' }
    ) as any
    expect(next).toMatchObject({ availability: 'unavailable', reasonCode: 'MODEL_NOT_READY' })
    expect(next.readinessReason).toBe('no_model')
  })

  test('a preparation paid another way than the payer asked for is refused, not recorded', () => {
    const prepared = (fundingSource?: string) =>
      answer('pi-durable.lead.prepare', 200, {
        data: {
          executionId: 'e',
          attemptId: 'a',
          selectionRef: 's',
          selectionRevision: 1,
          preparationRef: 'p',
          expiresAt: '2100-01-01T00:00:00.000Z',
          funding: fundingSource ? { fundingSource } : {},
        },
      })
    const effects = { now, publish: () => 'never', requestedFundingSource: 'byo_api' }
    for (const other of ['hq_managed', undefined]) {
      const refused = recordLeadStep('prepare', current, [prepared(other)] as never, effects) as any
      expect(refused).toMatchObject({
        state: 'blocked',
        availability: 'unavailable',
        reasonCode: 'REQUESTED_PAYER_MISMATCH',
      })
      expect(refused.preparationRef).toBeUndefined()
    }
    const kept = recordLeadStep('prepare', current, [prepared('byo_api')] as never, effects) as any
    expect(kept).toMatchObject({
      state: 'prepared',
      availability: 'available',
      preparationRef: 'p',
    })
  })

  test('publishes a completed answer once', () => {
    let published = 0
    const answers = [
      answer('pi-durable.lead.status', 200, {
        data: {
          status: {
            state: 'completed',
            result: { output: { sealed: { ckv: 1, nonce: 'n', ciphertext: 'c' } } },
          },
        },
      }),
    ] as never
    const first = recordLeadStep('status', { ...current, dispatchId: 'd' }, answers, {
      now,
      publish: () => `msg-${++published}`,
    }) as any
    expect(first.state).toBe('completed')
    expect(first.publishedMessageId).toBe('msg-1')
    const second = recordLeadStep('status', first, answers, {
      now,
      publish: () => `msg-${++published}`,
    }) as any
    expect(second.publishedMessageId).toBe('msg-1')
    expect(published).toBe(1)
  })

  test('names why the host left a run unknown, from the fixed cause list only', () => {
    // Mac re-check on main ac929bbf (pi-host 10.1.23, Nov 28): the host recorded the cut provider
    // as cause `provider_error`, but this projection kept only the state, so the turn still read
    // "Unknown" and never "Model provider unreachable".
    const events = [
      { sequence: 1, occurredAt: now(), type: 'status', data: { state: 'running' } },
      {
        sequence: 2,
        occurredAt: now(),
        type: 'status',
        data: {
          state: 'unknown',
          reasonCode: 'PI_INFERENCE_RECONCILIATION_REQUIRED',
          causeCode: 'provider_error',
        },
      },
      // A word outside the list, or a cause on any other state, is dropped.
      {
        sequence: 3,
        occurredAt: now(),
        type: 'status',
        data: { state: 'unknown', causeCode: 'sk-x' },
      },
      {
        sequence: 4,
        occurredAt: now(),
        type: 'status',
        data: { state: 'timed_out', causeCode: 'provider_error' },
      },
    ]
    const out = progressOf(
      [answer('pi-durable.lead.progress', 200, { data: { events } })] as never,
      0
    )
    expect(out).toEqual({
      nextSequence: 4,
      events: [
        { sequence: 1, occurredAt: now(), type: 'status', state: 'running' },
        {
          sequence: 2,
          occurredAt: now(),
          type: 'status',
          state: 'unknown',
          causeCode: 'provider_error',
        },
        { sequence: 3, occurredAt: now(), type: 'status', state: 'unknown' },
        { sequence: 4, occurredAt: now(), type: 'status', state: 'timed_out' },
      ],
    })
    expect(JSON.stringify(out)).not.toContain('PI_INFERENCE_RECONCILIATION_REQUIRED')
  })

  test('names why the host ended a run as failed, and keeps it', () => {
    const read = (from: object, state: string, code?: string, status = 200) =>
      recordLeadStep(
        'status',
        from as never,
        [
          answer(
            'pi-durable.lead.status',
            status,
            status === 200
              ? { data: { state, status: { state, ...(code ? { error: { code } } : {}) } } }
              : { error: { code } }
          ),
        ] as never,
        { now, publish: () => 'never' }
      )
    const running = { ...current, state: 'running', dispatchId: 'dsp' }
    for (const [code, reasonCode] of [
      ['PI_RUN_INTERRUPTED', 'RUN_INTERRUPTED'],
      ['PI_PROVIDER_REQUEST_FAILED', 'PROVIDER_UNREACHABLE'],
      ['PI_PROVIDER_THROTTLED', 'PROVIDER_BUSY'],
      ['PI_LEAD_SPEND_CAP_REACHED', 'SPEND_CAP_REACHED'],
    ] as const) {
      const failed = read(running, 'failed', code)
      expect(failed).toMatchObject({ state: 'failed', availability: 'available', reasonCode })
      // A machine that stops answering later does not take the reason away.
      expect(read(failed, 'failed', 'PI_LEAD_UNAVAILABLE', 503)).toEqual(failed)
    }
    // A code ADEA has no words for, or one on another state, names nothing.
    expect(read(running, 'failed', 'PI_RUN_FAILED').reasonCode).toBeUndefined()
    expect(read(running, 'timed_out', 'PI_RUN_INTERRUPTED').reasonCode).toBeUndefined()
  })

  test('takes the run a found receipt names', () => {
    const found = recordLeadStep(
      'status',
      { ...current, state: 'prepared', executionId: 'exe-1', attemptId: 'att-1' },
      [
        answer('pi-durable.lead.lookup', 200, {
          data: { receipt: { dispatchId: 'dsp', executionId: 'exe-2', attemptId: 'att-2' } },
        }),
      ] as never,
      { now, publish: () => 'never' }
    )
    expect(found).toMatchObject({
      state: 'starting',
      dispatchId: 'dsp',
      executionId: 'exe-2',
      attemptId: 'att-2',
    })
  })

  test('drops progress that is out of order instead of guessing', () => {
    const events = [
      { sequence: 2, occurredAt: now(), type: 'status', data: { state: 'running' } },
      { sequence: 1, occurredAt: now(), type: 'output' },
    ]
    const out = progressOf(
      [answer('pi-durable.lead.progress', 200, { data: { events } })] as never,
      0
    )
    expect(out).toEqual({ events: [], nextSequence: 0 })
  })
})

describe('the desktop bridge commands', () => {
  test('leave requests to Adea when there is no local agent', async () => {
    const invoke = createCommandSurface(tempDir())
    expect(
      await invoke('local_agent_request', { method: 'GET', path: `${base}/channels` })
    ).toEqual({ ok: true, value: { handled: false } })
    expect(await invoke('local_agent_content', { op: 'seal', args: [] })).toMatchObject({
      ok: false,
    })
  })

  test('name the missing keyring when this machine cannot open its conversations', async () => {
    const list = { method: 'GET', path: `${base}/agents` }
    const refusing = (error: Error) =>
      ({
        request: async () => {
          throw error
        },
      }) as unknown as LocalAgent
    const store = createUnavailableVaultKeyStore()
    let closed: Error | undefined
    try {
      store.get('service', 'account')
    } catch (error) {
      closed = error as Error
    }
    const invoke = createCommandSurface(tempDir(), {
      localAgent: refusing(closed!),
      keyringProblem: 'no_secret_service',
    })
    expect(await invoke('local_agent_request', list)).toEqual({
      ok: true,
      value: {
        handled: true,
        status: 503,
        body: { code: 'credential_store_unavailable', reason: 'no_secret_service' },
      },
    })
    const broken = createCommandSurface(tempDir(), { localAgent: refusing(new Error('other')) })
    expect(await broken('local_agent_request', list)).toMatchObject({ ok: false })
  })

  test('serve a conversation through the bridge and refuse malformed calls', async () => {
    const local = agent()
    const invoke = createCommandSurface(tempDir(), { localAgent: local })
    const lead = (await call(local, 'GET', '/agents/lead')).body.lead
    const created = (await invoke('local_agent_request', {
      method: 'POST',
      path: `${base}/channels`,
      body: { kind: 'direct_agent', agentId: lead.id },
    })) as { ok: true; value: { handled: true; status: number } }
    expect(created.value.status).toBe(201)
    expect(await invoke('local_agent_request', { method: 5, path: base })).toMatchObject({
      ok: false,
    })
    expect(await invoke('local_agent_content', { op: 'export', args: [] })).toMatchObject({
      ok: false,
    })
    expect(await invoke('local_agent_invoke', { area: 'shell', method: 'run' })).toMatchObject({
      ok: false,
    })
    expect(
      await invoke('local_agent_invoke', { area: 'turns', method: 'queued', args: [] })
    ).toEqual({
      ok: true,
      value: false,
    })
  })

  test('say why the machine refused a model call, by its code', async () => {
    // The bridge carries only an error's message, so a refused provider key has to be named in it.
    const refused = async () => {
      throw new ModelMetadataUnavailable('PROVIDER_POLICY_DENIED')
    }
    const invoke = createCommandSurface(tempDir(), {
      localAgent: { ...agent(), invoke: refused } as never,
    })
    expect(
      await invoke('local_agent_invoke', {
        area: 'models',
        method: 'createModelConnection',
        args: ['wrk_personal'],
      })
    ).toEqual({ ok: false, error: 'PROVIDER_POLICY_DENIED' })
  })
})

const DLG = `dlg_${'1'.repeat(26)}`
const EXE = `exe_${'2'.repeat(26)}`
const ATT = `att_${'3'.repeat(26)}`
const answerOf = (operation: string, status: number, body: unknown) =>
  ({
    operation,
    plaintext: Buffer.from(JSON.stringify({ status, body })).toString('base64url'),
    result: { targetDeviceId: 'dev' },
  }) as never
const child = (overrides: Record<string, unknown> = {}) => ({
  delegationId: DLG,
  childExecutionId: EXE,
  childAttemptId: ATT,
  role: 'researcher',
  state: 'running',
  awaitingInput: false,
  stopRequested: false,
  acceptedAt: '2026-11-03T00:00:00.000Z',
  updatedAt: '2026-11-03T00:00:01.000Z',
  revision: 1,
  internalNote: 'not for the renderer',
  ...overrides,
})

describe('child agents on this machine', () => {
  test('lists children with allowlisted fields and refuses an unsound page', () => {
    const page = childrenOf([
      answerOf('pi-durable.lead.children', 200, {
        data: { children: [child()], totalChildren: 1, complete: true },
      }),
    ]) as any
    expect(page.availability).toBe('available')
    expect(page.children[0].internalNote).toBeUndefined()
    expect(page.children[0].delegationId).toBe(DLG)
    const duplicated = childrenOf([
      answerOf('pi-durable.lead.children', 200, {
        data: { children: [child(), child()], totalChildren: 2, complete: true },
      }),
    ])
    expect(duplicated).toMatchObject({ reasonCode: 'RUNTIME_RESPONSE_INVALID' })
    const awaiting = childrenOf([
      answerOf('pi-durable.lead.children', 200, {
        data: { children: [child({ awaitingInput: true })], totalChildren: 1, complete: true },
      }),
    ])
    expect(awaiting).toMatchObject({ availability: 'unavailable' })
    expect(childrenOf([])).toMatchObject({ reasonCode: 'RUNTIME_UNAVAILABLE' })
  })

  test('reads a child cancel, and an unanswered one as an unknown outcome', () => {
    const done = child({
      state: 'cancelled',
      outcome: { state: 'cancelled', publication: { status: 'pending' } },
    })
    const ok = childCancelOf(
      [answerOf('pi-durable.lead.child-cancel', 200, { data: { child: done, attributed: true } })],
      DLG
    ) as any
    expect(ok).toMatchObject({ availability: 'available', attributed: true })
    expect(childCancelOf([], DLG)).toMatchObject({ reasonCode: 'OUTCOME_UNKNOWN' })
    expect(
      childCancelOf(
        [
          answerOf('pi-durable.lead.child-cancel', 200, {
            data: { child: done, attributed: true },
          }),
        ],
        `dlg_${'4'.repeat(26)}`
      )
    ).toMatchObject({ reasonCode: 'RUNTIME_RESPONSE_INVALID' })
  })

  test('reads a child target, or why there is none', () => {
    const target = {
      source: 'control_plane_reported',
      runtimeConnectionId: `rtc_${'5'.repeat(26)}`,
      nativeSessionId: `ses_${'6'.repeat(26)}`,
      nativeTaskId: `tsk_${'7'.repeat(26)}`,
      nativeState: 'running',
      observedAt: '2026-11-03T00:00:02.000Z',
    }
    const found = childTargetOf(
      [
        answerOf('pi-durable.lead.child-target', 200, {
          data: { child: child(), target },
        }),
      ],
      DLG
    ) as any
    expect(found.childTarget.availability).toBe('available')
    expect(found.childTarget.target.nativeTaskId).toBe(target.nativeTaskId)
    const none = childTargetOf(
      [
        answerOf('pi-durable.lead.child-target', 200, {
          data: { child: child(), target: null, unavailableReason: 'NOT_STARTED' },
        }),
      ],
      DLG
    ) as any
    expect(none.childTarget).toEqual({ availability: 'unavailable', reasonCode: 'NOT_STARTED' })
  })

  test('publishes a finished child to the timeline once, as the sealed conclusion', async () => {
    const local = agent()
    const lead = (await call(local, 'GET', '/agents/lead')).body.lead
    const channel = (
      await call(local, 'POST', '/channels', { kind: 'direct_agent', agentId: lead.id })
    ).body.channel
    const prompt = await local.content.seal('turn-9', 'prompt', 'go')
    await call(local, 'POST', `/channels/${channel.id}/messages`, {
      messageId: 'turn-9',
      bodySealed: prompt,
      leadTurn: true,
    })
    const conclusion = await local.content.sealField('turn-9', `conclusion:${DLG}`, 'found it')
    const answers = [
      answerOf('pi-durable.child.publication.current', 200, {
        data: {
          publication: {
            schemaVersion: 'pi-child-publication/v1',
            delegationId: DLG,
            role: 'researcher',
            state: 'completed',
            sealedConclusion: conclusion,
          },
        },
      }),
    ]
    const publish = () =>
      call(local, 'POST', '/lead-turns/turn-9/relay/child-publication', { answers })
    expect((await publish()).body).toEqual({ published: 1 })
    expect((await publish()).body).toEqual({ published: 1 })
    const listed = await call(local, 'GET', `/channels/${channel.id}/messages?limit=10`)
    const agentMessages = listed.body.messages.filter(
      (message: any) => message.sender.kind === 'agent'
    )
    expect(agentMessages).toHaveLength(1)
    expect(await local.content.open(agentMessages[0].bodySealed)).toBe('found it')
  })
})

describe('turns on a directly paired machine', () => {
  test('run there once chosen, and its sealed answers are kept under this machine key', async () => {
    const identity = derivePiDeviceIdentity(Buffer.alloc(32, 7))
    const pairing = deriveLocalPiDevicePairing(Buffer.alloc(32, 7), identity)
    // The other machine's content key: this machine cannot derive it, only open its wraps.
    const remoteWorkspace = 'remote-workspace'
    const remoteKey = await deriveContentKey(new Uint8Array(32).fill(9), remoteWorkspace, 1)
    const remoteContent = {
      sealField: (messageId: string, field: string, plaintext: string) =>
        sealContent(remoteKey, { workspaceId: remoteWorkspace, messageId, field }, plaintext),
      openField: (messageId: string, field: string, seal: ContentSeal) =>
        openContent(remoteKey, { workspaceId: remoteWorkspace, messageId, field }, seal),
    }
    let chosen: DirectChoice = { kind: 'local' }
    const opened: string[] = []
    const local = createLocalAgent({
      store: openLocalAgentStore(join(tempDir(), 'd.sqlite')),
      scope: () => ({ identity, pairing }),
      host: () => undefined,
      direct: {
        chosen: () => chosen,
        open: async (id) => {
          opened.push(id)
          return {
            workspaceId: remoteWorkspace,
            principalId: pairing.relay.principalId,
            deviceId: 'remote-device',
            content: remoteContent,
          } as never
        },
      },
    })
    expect(local.available()).toBe(false)
    chosen = { kind: 'direct', id: 'studio' }
    expect(local.available()).toBe(true)

    const lead = (await call(local, 'GET', '/agents/lead')).body.lead
    const channel = (
      await call(local, 'POST', '/channels', { kind: 'direct_agent', agentId: lead.id })
    ).body.channel
    await call(local, 'POST', `/channels/${channel.id}/messages`, {
      messageId: 'turn-1',
      bodySealed: await local.content.seal('turn-1', 'prompt', 'go'),
      leadTurn: true,
    })
    const conclusion = await remoteContent.sealField('turn-1', `conclusion:${DLG}`, 'done there')
    const answers = [
      answerOf('pi-durable.child.publication.current', 200, {
        data: {
          publication: {
            schemaVersion: 'pi-child-publication/v1',
            delegationId: DLG,
            role: 'researcher',
            state: 'completed',
            sealedConclusion: conclusion,
          },
        },
      }),
    ]
    expect(
      (await call(local, 'POST', '/lead-turns/turn-1/relay/child-publication', { answers })).body
    ).toEqual({ published: 1 })
    expect(opened).toEqual(['studio'])
    const listed = await call(local, 'GET', `/channels/${channel.id}/messages?limit=10`)
    const kept = listed.body.messages.find((message: any) => message.sender.kind === 'agent')
    // Stored under this machine's own key, so it opens here with no session to the other machine.
    expect(kept.bodySealed.workspaceId).toBe(pairing.controlPlaneWorkspaceId)
    expect(await local.content.open(kept.bodySealed)).toBe('done there')
  })

  test('two reads of the same finished turn both keep its answer', async () => {
    const identity = derivePiDeviceIdentity(Buffer.alloc(32, 7))
    const pairing = deriveLocalPiDevicePairing(Buffer.alloc(32, 7), identity)
    const remoteWorkspace = 'remote-workspace'
    const remoteKey = await deriveContentKey(new Uint8Array(32).fill(9), remoteWorkspace, 1)
    const remoteContent = {
      sealField: (messageId: string, field: string, plaintext: string) =>
        sealContent(remoteKey, { workspaceId: remoteWorkspace, messageId, field }, plaintext),
      openField: (messageId: string, field: string, seal: ContentSeal) =>
        openContent(remoteKey, { workspaceId: remoteWorkspace, messageId, field }, seal),
    }
    const store = openLocalAgentStore(join(tempDir(), 'd.sqlite'))
    const local = createLocalAgent({
      store,
      scope: () => ({ identity, pairing }),
      host: () => undefined,
      direct: {
        chosen: () => ({ kind: 'direct', id: 'studio' }),
        open: async () =>
          ({
            workspaceId: remoteWorkspace,
            principalId: pairing.relay.principalId,
            deviceId: 'remote-device',
            content: remoteContent,
          }) as never,
      },
    })
    const lead = (await call(local, 'GET', '/agents/lead')).body.lead
    const channel = (
      await call(local, 'POST', '/channels', { kind: 'direct_agent', agentId: lead.id })
    ).body.channel
    await call(local, 'POST', `/channels/${channel.id}/messages`, {
      messageId: 'turn-1',
      bodySealed: await local.content.seal('turn-1', 'prompt', 'go'),
      leadTurn: true,
    })
    store.saveLeadTurnStatus('turn-1', {
      ...store.leadTurn('turn-1')!.status,
      state: 'running',
      dispatchId: 'dsp-1',
    })
    const sealed = await remoteContent.sealField('turn-1', 'answer', 'done there')
    const answers = [
      answerOf('pi-durable.lead.status', 200, {
        data: { status: { state: 'completed', result: { output: { sealed } } } },
      }),
    ]
    const read = () => call(local, 'POST', '/lead-turns/turn-1/relay/status', { answers })
    await Promise.all([read(), read()])
    const listed = await call(local, 'GET', `/channels/${channel.id}/messages?limit=10`)
    const kept = listed.body.messages.filter((message: any) => message.sender.kind === 'agent')
    expect(kept).toHaveLength(1)
    const status = store.leadTurn('turn-1')!.status as any
    expect(status.reasonCode).not.toBe('PUBLICATION_WITHHELD')
    expect(status.publishedMessageId).toBe(kept[0].id)
  })

  test('an answer that could not be saved is read again, not withheld', async () => {
    const dataDir = tempDir()
    const local = agent(dataDir)
    const lead = (await call(local, 'GET', '/agents/lead')).body.lead
    const { channel } = (
      await call(local, 'POST', '/channels', { kind: 'direct_agent', agentId: lead.id })
    ).body
    await call(local, 'POST', `/channels/${channel.id}/messages`, {
      messageId: 'turn-1',
      bodySealed: await local.content.seal('turn-1', 'prompt', 'go'),
      leadTurn: true,
    })
    const sealed = await local.content.sealField('turn-1', 'answer', 'done')
    const answers = [
      answerOf('pi-durable.lead.status', 200, {
        data: { status: { state: 'completed', result: { output: { sealed } } } },
      }),
    ]
    const read = () => call(local, 'POST', '/lead-turns/turn-1/relay/status', { answers })
    const file = new Database(localAgentStorePath(dataDir))
    file.exec(
      "CREATE TRIGGER full BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'disk full'); END"
    )
    await expect(read()).rejects.toThrow('disk full')
    // The turn is not over for the app: whatever follows it reads it again.
    expect((await call(local, 'GET', '/lead-turns/turn-1')).body.leadTurn.state).toBe('blocked')
    file.exec('DROP TRIGGER full')
    file.close()
    const { leadTurn } = (await read()).body
    expect(leadTurn).toMatchObject({ state: 'completed', availability: 'available' })
    const listed = await call(local, 'GET', `/channels/${channel.id}/messages?limit=10`)
    const kept = listed.body.messages.find(({ id }: any) => id === leadTurn.publishedMessageId)
    expect(await local.content.open(kept.bodySealed)).toBe('done')
  })

  test('a chosen machine that is unavailable never runs anything on this machine', async () => {
    const identity = derivePiDeviceIdentity(Buffer.alloc(32, 7))
    const pairing = deriveLocalPiDevicePairing(Buffer.alloc(32, 7), identity)
    // A revoked choice and an unreadable pairing store read the same: unavailable, not local.
    let hostAsked = 0
    let opened = 0
    const local = createLocalAgent({
      store: openLocalAgentStore(join(tempDir(), 'u.sqlite')),
      scope: () => ({ identity, pairing }),
      host: () => {
        hostAsked++
        return { hostOrigin: 'http://127.0.0.1:1', pairing, identity, ready: () => true }
      },
      direct: {
        chosen: () => ({ kind: 'unavailable' }),
        open: async () => {
          opened++
          throw new Error('not reached')
        },
      },
    })
    expect(local.available()).toBe(false)
    const lead = (await call(local, 'GET', '/agents/lead')).body.lead
    const channel = (
      await call(local, 'POST', '/channels', { kind: 'direct_agent', agentId: lead.id })
    ).body.channel
    const admitted = await call(local, 'POST', `/channels/${channel.id}/messages`, {
      messageId: 'turn-1',
      bodySealed: await local.content.seal('turn-1', 'prompt', 'go'),
      leadTurn: true,
    })
    expect(admitted).toMatchObject({ status: 503, body: { code: 'local_agent_unavailable' } })
    await expect(local.invoke('turns', 'prepare', ['turn-1'])).rejects.toMatchObject({
      status: 503,
    })
    await expect(local.invoke('models', 'listModelConnections', [WORKSPACE])).rejects.toMatchObject(
      { status: 503 }
    )
    expect(hostAsked).toBe(0)
    expect(opened).toBe(0)
  })

  test('each turn stays on the host it was admitted to, across a change and a restart', async () => {
    const identity = derivePiDeviceIdentity(Buffer.alloc(32, 7))
    const pairing = deriveLocalPiDevicePairing(Buffer.alloc(32, 7), identity)
    const machines = await Promise.all(
      ['a', 'b'].map(async (id, index) => {
        const workspaceId = `workspace-${id}`
        const key = await deriveContentKey(new Uint8Array(32).fill(20 + index), workspaceId, 1)
        return {
          id,
          workspaceId,
          content: {
            sealField: (messageId: string, field: string, plaintext: string) =>
              sealContent(key, { workspaceId, messageId, field }, plaintext),
            openField: (messageId: string, field: string, seal: ContentSeal) =>
              openContent(key, { workspaceId, messageId, field }, seal),
          },
        }
      })
    )
    const storePath = join(tempDir(), 'two.sqlite')
    let chosen: DirectChoice = { kind: 'direct', id: 'a' }
    const gone = new Set<string>()
    const opened: string[] = []
    const open = () =>
      createLocalAgent({
        store: openLocalAgentStore(storePath),
        scope: () => ({ identity, pairing }),
        host: () => undefined,
        direct: {
          chosen: () => chosen,
          open: async (id) => {
            opened.push(id)
            if (gone.has(id)) throw new Error('DIRECT_HOST_UNAVAILABLE')
            const machine = machines.find((entry) => entry.id === id)!
            return {
              workspaceId: machine.workspaceId,
              principalId: pairing.relay.principalId,
              deviceId: `device-${id}`,
              content: machine.content,
              lead: { leadTurnEvents: async () => ({ ranOn: id }) },
              approvals: { answerApproval: async () => ({ ranOn: id }) },
            } as never
          },
        },
      })
    let local = open()
    const lead = (await call(local, 'GET', '/agents/lead')).body.lead
    const channel = (
      await call(local, 'POST', '/channels', { kind: 'direct_agent', agentId: lead.id })
    ).body.channel
    const admit = async (messageId: string) =>
      call(local, 'POST', `/channels/${channel.id}/messages`, {
        messageId,
        bodySealed: await local.content.seal(messageId, 'prompt', `go ${messageId}`),
        leadTurn: true,
      })
    const intentWorkspace = async (intentId: string) => {
      const answer = await call(local, 'GET', `/lead-turns/${intentId}/relay-intent`)
      return answer.status === 200 ? answer.body.intent.workspaceId : answer.body.code
    }
    expect((await admit('turn-1')).status).toBe(201)
    // The person switches machines: only the next turn moves.
    chosen = { kind: 'direct', id: 'b' }
    expect((await admit('turn-2')).status).toBe(201)
    expect(await intentWorkspace('turn-1')).toBe('workspace-a')
    expect(await intentWorkspace('turn-2')).toBe('workspace-b')

    // A child's answer from turn 1 opens under machine a's key, even with b chosen.
    const conclusion = await machines[0]!.content.sealField(
      'turn-1',
      `conclusion:${DLG}`,
      'done on a'
    )
    const publication = (sealedConclusion: unknown, delegationId = DLG) => [
      answerOf('pi-durable.child.publication.current', 200, {
        data: {
          publication: {
            schemaVersion: 'pi-child-publication/v1',
            delegationId,
            role: 'researcher',
            state: 'completed',
            sealedConclusion,
          },
        },
      }),
    ]
    expect(
      (
        await call(local, 'POST', '/lead-turns/turn-1/relay/child-publication', {
          answers: publication(conclusion),
        })
      ).body
    ).toEqual({ published: 1 })

    // Event reads and approvals go to the turn's host too, found by its prompt or its dispatch.
    expect(
      await local.invoke('events', 'leadTurnEvents', [
        { dispatchId: 'dispatch-1', messageId: 'turn-1', afterSeq: 0, waitMs: 0 },
      ])
    ).toEqual({ ranOn: 'a' })
    const records = openLocalAgentStore(storePath)
    records.saveLeadTurnStatus('turn-1', {
      ...records.leadTurn('turn-1')!.status,
      dispatchId: 'dispatch-1',
    })
    records.close()
    expect(
      await local.invoke('events', 'answerApproval', [
        { dispatchId: 'dispatch-1', approvalId: 'ap-1', effectDigest: 'x', decision: 'deny' },
      ])
    ).toEqual({ ranOn: 'a' })

    // After a restart the turns still know their hosts.
    local = open()
    expect(await intentWorkspace('turn-1')).toBe('workspace-a')
    expect(await intentWorkspace('turn-2')).toBe('workspace-b')

    // Machine a goes away: turn 1 fails there and is never sent to b.
    gone.add('a')
    local = open()
    opened.length = 0
    expect(await intentWorkspace('turn-1')).toBe('local_agent_unavailable')
    const second = `dlg_${'2'.repeat(26)}`
    const later = await machines[0]!.content.sealField('turn-1', `conclusion:${second}`, 'late')
    const step = await call(local, 'POST', '/lead-turns/turn-1/relay/child-publication', {
      answers: publication(later, second),
    })
    expect(step).toMatchObject({ status: 503, body: { code: 'local_agent_unavailable' } })
    expect(opened.length).toBeGreaterThan(0)
    expect(opened.every((id) => id === 'a')).toBe(true)
    const kept = (await call(local, 'GET', `/channels/${channel.id}/messages?limit=10`)).body
      .messages
    expect(kept.filter((message: any) => message.sender.kind === 'agent')).toHaveLength(1)
    expect(await intentWorkspace('turn-2')).toBe('workspace-b')
  })
})

describe('model connections on this machine', () => {
  test('follow the host to its new port after it restarts', async () => {
    const identity = derivePiDeviceIdentity(Buffer.alloc(32, 7))
    const pairing = deriveLocalPiDevicePairing(Buffer.alloc(32, 7), identity)
    let hostOrigin = 'http://127.0.0.1:3210'
    const envelopes: string[] = []
    const local = createLocalAgent({
      store: openLocalAgentStore(join(tempDir(), 'c.sqlite')),
      scope: () => ({ identity, pairing }),
      host: () => ({ hostOrigin, pairing, identity, ready: () => true }),
      fetchImpl: (async (input: string | URL | Request) => {
        const url = new URL(input instanceof Request ? input.url : String(input))
        if (url.pathname.endsWith('/envelopes')) {
          envelopes.push(url.origin)
          return new Response(null, { status: 503 })
        }
        return new Response(null, { status: 200 })
      }) as unknown as typeof fetch,
    })
    await local.invoke('models', 'listModelConnections', [WORKSPACE]).catch(() => undefined)
    // The host restarted on another port (3210 was busy): a new session, a new call.
    hostOrigin = 'http://127.0.0.1:3211'
    await local.invoke('models', 'listModelConnections', [WORKSPACE]).catch(() => undefined)
    expect(envelopes.length).toBeGreaterThan(1)
    expect(envelopes.at(-1)).toBe('http://127.0.0.1:3211')
  })
})

describe('the owner approver key', () => {
  test('is a session key of the same person as the device, listed in the signed keyring', async () => {
    const identity = derivePiDeviceIdentity(Buffer.alloc(32, 7))
    const pairing = deriveLocalPiDevicePairing(Buffer.alloc(32, 7), identity)
    const { keyring } = await signLocalKeyring({
      hostOrigin: 'http://127.0.0.1:1',
      pairing,
      identity,
    })
    const device = keyring.entries.find((entry) => entry.kind === 'device')!
    const session = keyring.entries.find((entry) => entry.kind === 'session')!
    expect(session.senderKeyId.startsWith('spk_')).toBe(true)
    expect(session.principalId).toBe(device.principalId)
    expect(session.scope).toBeUndefined()
    expect(session.revokedAt).toBeUndefined()
    expect(session.senderKeyId).not.toBe(device.senderKeyId)
    // Stable across starts, so the host sees the same keyring each time.
    const again = await signLocalKeyring({ hostOrigin: 'http://127.0.0.1:1', pairing, identity })
    expect(again.keyring.entries.map((entry) => entry.senderKeyId)).toEqual(
      keyring.entries.map((entry) => entry.senderKeyId)
    )
  })
})

describe('searching the local workspace', () => {
  test('matches conversation and agent names, and pages', async () => {
    const local = agent()
    const lead = (await call(local, 'GET', '/agents/lead')).body.lead
    for (const title of ['Trip planning', 'Tax planning', 'Recipes'])
      await call(
        local,
        'POST',
        '/channels',
        { kind: 'direct_agent', agentId: lead.id, title, mode: 'new_topic' },
        { 'idempotency-key': title }
      )
    const found = await call(local, 'GET', '/search?q=planning&limit=1')
    expect(found.status).toBe(200)
    expect(found.body.results).toHaveLength(1)
    expect(found.body.results[0].kind).toBe('channel')
    expect(found.body.nextOffset).toBe(1)
    const next = await call(local, 'GET', '/search?q=planning&limit=5&offset=1')
    expect(next.body.results).toHaveLength(1)
    expect(next.body.nextOffset).toBeUndefined()
    expect((await call(local, 'GET', '/search?q=p')).status).toBe(400)
    const byAgent = await call(
      local,
      'GET',
      `/search?q=${encodeURIComponent(lead.name.slice(0, 3))}`
    )
    expect(byAgent.body.results.some((result: any) => result.kind === 'agent')).toBe(true)
  })
})

test('real local store and API client reopen guest conversations without any network or account', async () => {
  const { AgentHqApiClient } = await import('../../../packages/api-client/src/index')
  const directory = tempDir()
  const vault = createInMemoryVaultKeyStore()
  let networkCalls = 0
  const client = new AgentHqApiClient({
    baseUrl: '/api',
    client: 'desktop',
    fetchImpl: async () => {
      networkCalls++
      throw new Error('network deliberately unavailable')
    },
  })
  const first = agent(directory, vault)
  client.useLocalAgent(WORKSPACE, first)
  const workspace = await client.getWorkspace(WORKSPACE)
  expect(workspace.workspace.id).toBe(WORKSPACE)
  expect(workspace.agents).toHaveLength(1)
  const created = await first.request({
    method: 'POST',
    path: `${base}/channels`,
    body: { kind: 'direct_agent', agentId: workspace.agents[0]!.id, title: 'Retained guest chat' },
    headers: { 'idempotency-key': 'guest-reopen-proof' },
  })
  expect(created.handled).toBe(true)
  client.useLocalAgent(WORKSPACE, agent(directory, vault))
  const channels = await client.listChannels(WORKSPACE)
  expect(channels.some((channel) => channel.title === 'Retained guest chat')).toBe(true)
  expect((await client.getWorkspace(WORKSPACE)).agents[0]!.id).toBe(workspace.agents[0]!.id)
  expect(networkCalls).toBe(0)
})

describe('provider keys on this machine', () => {
  test('are managed by the machine itself, and unavailable while no host runs', async () => {
    const local = agent()
    const listed = await local.request({ method: 'GET', path: '/workspaces/wrk/provider-keys' })
    expect(listed).toEqual({ handled: true, status: 503, body: { code: 'pi_device_unavailable' } })
  })

  test('name why no host runs, and Start reaches the manager with no host running', async () => {
    const starts: string[] = []
    const local = createDeviceLocalAgent({
      dataDir: tempDir(),
      credentialStore: createInMemoryVaultKeyStore(),
      host: () => undefined,
      hostControl: {
        status: () => 'host_not_ready',
        start: async () => {
          starts.push('start')
          return 'running'
        },
      },
    })
    const id = '00000000-0000-4000-8000-0000000000aa'
    const listed = await local.request({ method: 'GET', path: `/workspaces/${id}/provider-keys` })
    expect(listed).toEqual({
      handled: true,
      status: 503,
      body: { code: 'pi_device_unavailable', reason: 'host_not_ready' },
    })
    const started = await local.request({
      method: 'POST',
      path: `/workspaces/${id}/provider-keys/host/start`,
      body: {},
    })
    expect(started).toEqual({ handled: true, status: 200, body: { status: 'running' } })
    expect(starts).toEqual(['start'])
  })
})

describe('launch decisions on this machine', () => {
  test('are answered by the machine itself, and unavailable while no host runs', async () => {
    const local = agent()
    const answer = await local.request({
      method: 'POST',
      path: '/workspaces/wrk/decisions/resolve',
      body: { operation: 'decision.resolve' },
    })
    expect(answer).toEqual({ handled: true, status: 503, body: { code: 'pi_device_unavailable' } })
  })
})

describe("this computer's agent host", () => {
  test("reads unavailable to the picker while it doesn't answer, and a turn it didn't answer rechecks it", async () => {
    const identity = derivePiDeviceIdentity(Buffer.alloc(32, 7))
    const pairing = deriveLocalPiDevicePairing(Buffer.alloc(32, 7), identity)
    let ready = true
    let rechecks = 0
    const local = createLocalAgent({
      store: openLocalAgentStore(join(tempDir(), 'h.sqlite')),
      scope: () => ({ identity, pairing }),
      host: () => ({
        hostOrigin: 'http://127.0.0.1:3210',
        pairing,
        identity,
        ready: () => ready,
        recheck: () => {
          rechecks += 1
          ready = false
        },
      }),
      fetchImpl: (async (input: string | URL | Request) => {
        const url = new URL(input instanceof Request ? input.url : String(input))
        // The host took the keyring, then stopped answering (the cert's kill -STOP).
        if (url.pathname.endsWith('/envelopes')) throw new Error('The operation timed out.')
        return new Response(null, { status: 200 })
      }) as unknown as typeof fetch,
    })
    expect((await call(local, 'GET', '/local-machine')).body).toEqual({ available: true })

    const lead = (await call(local, 'GET', '/agents/lead')).body.lead
    const channel = (
      await call(local, 'POST', '/channels', { kind: 'direct_agent', agentId: lead.id })
    ).body.channel
    await call(local, 'POST', `/channels/${channel.id}/messages`, {
      messageId: 'turn-1',
      bodySealed: await local.content.seal('turn-1', 'prompt', 'go'),
      leadTurn: true,
    })
    const refused = await local.invoke('turns', 'prepare', ['turn-1']).then(
      () => undefined,
      (error: unknown) => error
    )
    expect((refused as { code?: string }).code).toBe('RELAY_UNAVAILABLE')
    expect(rechecks).toBe(1)
    expect((await call(local, 'GET', '/local-machine')).body).toEqual({ available: false })
    // Until it answers again the next turn is refused at once, here, and goes nowhere else.
    expect(
      await local.invoke('turns', 'prepare', ['turn-1']).catch((error: Error) => error.message)
    ).toBe('local_agent_unavailable')
    ready = true
    expect((await call(local, 'GET', '/local-machine')).body).toEqual({ available: true })
  })

  test('a ready host that refuses the session keyring logs why the session did not open', async () => {
    const identity = derivePiDeviceIdentity(Buffer.alloc(32, 9))
    const pairing = deriveLocalPiDevicePairing(Buffer.alloc(32, 9), identity)
    const local = createLocalAgent({
      store: openLocalAgentStore(join(tempDir(), 'k.sqlite')),
      scope: () => ({ identity, pairing }),
      host: () => ({
        hostOrigin: 'http://127.0.0.1:3210',
        pairing,
        identity,
        ready: () => true,
        recheck: () => undefined,
      }),
      // A host started without PI_HOST_RELAY_KEYRING_HEAD_FILE refuses every keyring PUT.
      fetchImpl: (async () =>
        Response.json(
          { error: { code: 'PI_HOST_CONFIGURATION_REQUIRED:PI_HOST_RELAY_KEYRING_HEAD_FILE' } },
          { status: 409 }
        )) as unknown as typeof fetch,
    })
    const logged: string[] = []
    const original = console.error
    console.error = (...args: unknown[]) => logged.push(args.map(String).join(' '))
    try {
      expect(
        await local
          .invoke('models', 'listModelConnections', ['wrk'])
          .catch((error: Error) => error.message)
      ).toBe('local_agent_unavailable')
    } finally {
      console.error = original
    }
    expect(logged).toEqual([
      'local agent: the host session did not open (LOCAL_HOST_KEYRING_REFUSED)',
    ])
  })

  test('a refused model call goes to the shell log with its call and code, not its message', async () => {
    const identity = derivePiDeviceIdentity(Buffer.alloc(32, 10))
    const pairing = deriveLocalPiDevicePairing(Buffer.alloc(32, 10), identity)
    const shellLog: string[] = []
    const local = createLocalAgent({
      store: openLocalAgentStore(join(tempDir(), 'm.sqlite')),
      scope: () => ({ identity, pairing }),
      // The Pi host is not serving (on Linux: it stopped on relay_primary_changed).
      host: () => ({ hostOrigin: 'http://127.0.0.1:1', pairing, identity, ready: () => false }),
      log: (line) => shellLog.push(line),
    })
    expect(
      await local
        .invoke('models', 'listModelConnections', ['wrk'])
        .catch((error: Error) => error.message)
    ).toBe('local_agent_unavailable')
    expect(
      await local
        .invoke('models', 'createModelConnection', ['wrk', { credentialRef: 'crd_x' }])
        .catch((error: Error) => error.message)
    ).toBe('local_agent_unavailable')
    expect(shellLog).toEqual([
      'local agent: model call listModelConnections refused (local_agent_unavailable)',
      'local agent: model call createModelConnection refused (local_agent_unavailable)',
    ])
  })
})
