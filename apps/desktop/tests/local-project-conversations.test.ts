import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentHqApiClient } from '../../../packages/api-client/src/index'
import { createDesktopIdentityAuthority } from '../shell/src/dev-runtime/channel/identity'
import { createInMemoryVaultKeyStore } from '../shell/src/dev-runtime/vault'
import { createDeviceLocalAgent } from '../shell/src/local-agent'
import { createCommandSurface } from '../shell/src/commands'
import { openLocalAgentStore } from '../shell/src/local-agent/store'
import { createLocalProjectAuthorization } from '../shell/src/local-agent/projects'
import { createProjectConversationAuthorization } from '../shell/src/local-agent/project-conversations'
import { standInEngine } from './support/engine-stand-in'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const A = '00000000-0000-4000-8000-000000000111'
const B = '00000000-0000-4000-8000-000000000222'
const credential = { kind: 'temporary' as const, credential: `adea_tmp_${'a'.repeat(43)}` }
function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), 'local-project-chat-'))
  dirs.push(dataDir)
  let now = Date.now(),
    paused = false,
    network = 0
  const identity = createDesktopIdentityAuthority({
    readSession: () => null,
    dataDir,
    now: () => now,
    verifier: {
      verifySession: async () => [A, B],
      verifyNodeEligibility: async () => undefined,
    },
  })
  const vault = createInMemoryVaultKeyStore()
  const make = () =>
    createDeviceLocalAgent({
      dataDir,
      credentialStore: vault,
      host: () => undefined,
      roamTurns: standInEngine(),
      authorizeProjects: createLocalProjectAuthorization(identity, () => paused),
      authorizeProjectConversations: createProjectConversationAuthorization(identity, () => paused),
    })
  const client = new AgentHqApiClient({
    baseUrl: '/api',
    client: 'desktop',
    fetchImpl: async () => {
      network++
      throw new Error('network deliberately unavailable')
    },
  })
  const port = make()
  const workspace = identity.currentScope().workspaceId
  client.useLocalAgent(workspace, port)
  return {
    dataDir,
    identity,
    vault,
    port,
    make,
    client,
    workspace,
    network: () => network,
    pause: () => {
      paused = true
    },
    expire: () => {
      now += 7 * 24 * 60 * 60 * 1000
    },
  }
}
async function project(s: ReturnType<typeof fixture>, workspace = s.workspace) {
  return (
    await s.client.createProject(workspace, { id: A, name: 'Private project', iconKey: 'folder' })
  ).project
}

test('local project creation gets one primary chat and durable sealed topics through real client without cloud', async () => {
  const s = fixture()
  await project(s)
  const primary = (await s.client.listChannels(s.workspace))[0]!
  expect(primary).toMatchObject({ kind: 'project', projectId: A, isPrimaryProjectChannel: true })
  expect(await s.client.listChannels(s.workspace)).toHaveLength(1)
  const created = await s.client.createProjectChannel(s.workspace, {
    projectId: A,
    title: 'Private topic',
    idempotencyKey: 'topic-1',
  })
  expect(created.channel).toMatchObject({
    kind: 'project',
    projectId: A,
    isPrimaryProjectChannel: false,
  })
  expect(
    (
      await s.client.createProjectChannel(s.workspace, {
        projectId: A,
        title: 'Private topic',
        idempotencyKey: 'topic-1',
      })
    ).channel.id
  ).toBe(created.channel.id)
  const bodySealed = await s.port.content.seal('project-message-1', 'body', 'retained secret')
  const posted = await s.port.request({
    method: 'POST',
    path: `/v1/workspaces/${s.workspace}/channels/${created.channel.id}/messages`,
    body: { messageId: 'project-message-1', bodySealed },
  })
  expect(posted).toMatchObject({ handled: true, status: 201 })
  expect(JSON.stringify(posted)).not.toContain('retained secret')
  const reopened = s.make()
  s.client.useLocalAgent(s.workspace, reopened)
  expect((await s.client.listChannels(s.workspace)).map((c) => c.id)).toContain(primary.id)
  const read = await reopened.request({
    method: 'GET',
    path: `/v1/workspaces/${s.workspace}/messages/project-message-1`,
  })
  expect(read).toMatchObject({ handled: true, status: 200 })
  if (read.handled)
    expect(await reopened.content.open((read.body as any).message.bodySealed)).toBe(
      'retained secret'
    )
  expect(s.network()).toBe(0)
})

test('foreign workspace cannot list, search, read, mutate, or mark a project chat read', async () => {
  const s = fixture()
  await project(s)
  const channel = (await s.client.listChannels(s.workspace))[0]!
  const bodySealed = await s.port.content.seal('private-msg', 'body', 'not shared')
  await s.port.request({
    method: 'POST',
    path: `/v1/workspaces/${s.workspace}/channels/${channel.id}/messages`,
    body: { messageId: 'private-msg', bodySealed },
  })
  await s.identity.selectWorkspace({ workspaceId: B, credential })
  s.client.useLocalAgent(B, s.port)
  expect(await s.client.listChannels(B)).toEqual([])
  expect(JSON.stringify(await s.client.searchWorkspace(B, { query: 'Private' }))).not.toContain(
    channel.id
  )
  expect(JSON.stringify(await s.client.getReadState(B))).not.toContain(channel.id)
  expect(JSON.stringify(await s.client.markAllRead(B))).not.toContain(channel.id)
  for (const [method, path] of [
    ['GET', `channels/${channel.id}`],
    ['PATCH', `channels/${channel.id}`],
    ['GET', `channels/${channel.id}/messages`],
    ['POST', `channels/${channel.id}/messages`],
    ['GET', 'messages/private-msg'],
    ['DELETE', 'messages/private-msg'],
    ['POST', `read-state/channels/${channel.id}`],
  ]) {
    expect(
      await s.port.request({
        method: method!,
        path: `/v1/workspaces/${B}/${path}`,
        body: {},
        headers: { 'if-match': '1' },
      })
    ).toMatchObject({ handled: true, status: 404 })
  }
  expect(s.network()).toBe(0)
})

test('retired project chats are retained but never resurrected or written through topic creation', async () => {
  const s = fixture()
  await project(s)
  const primary = (await s.client.listChannels(s.workspace))[0]!
  await s.client.archiveProject(s.workspace, A)
  expect(await s.client.listChannels(s.workspace)).toEqual([])
  await expect(
    s.client.createProjectChannel(s.workspace, {
      projectId: A,
      title: 'No',
      idempotencyKey: 'retired',
    })
  ).rejects.toThrow()
  const archived = (await s.client.listArchivedProjects(s.workspace))[0]!
  await s.client.restoreProject(s.workspace, A, {
    confirmed: true,
    expectedVersion: archived.version,
  })
  expect((await s.client.listChannels(s.workspace))[0]!.id).toBe(primary.id)
  await s.client.deleteProject(s.workspace, A)
  expect(await s.client.listChannels(s.workspace)).toEqual([])
  expect(s.network()).toBe(0)
})

test('cleanup pause and expired selection refuse project access without deleting existing records', async () => {
  const s = fixture()
  await s.identity.selectWorkspace({ workspaceId: B, credential })
  s.client.useLocalAgent(B, s.port)
  await project(s, B)
  const primary = (await s.client.listChannels(B))[0]!
  s.expire()
  expect(await s.client.listChannels(B)).toEqual([])
  await expect(s.client.getChannel(B, primary.id)).rejects.toThrow()
  await s.identity.selectWorkspace({ workspaceId: B, credential })
  expect((await s.client.listChannels(B))[0]!.id).toBe(primary.id)
  s.pause()
  expect(await s.client.listChannels(B)).toEqual([])
  await expect(
    s.client.createProjectChannel(B, { projectId: A, title: 'No', idempotencyKey: 'paused' })
  ).rejects.toThrow()
  expect(s.network()).toBe(0)
})

test('another native owner with the same workspace id cannot adopt existing project conversations', async () => {
  const s = fixture()
  await s.identity.selectWorkspace({ workspaceId: A, credential })
  s.client.useLocalAgent(A, s.port)
  await project(s, A)
  const primary = (await s.client.listChannels(A))[0]!
  const other = createDesktopIdentityAuthority({
    readSession: () => null,
    dataDir: join(s.dataDir, 'other-owner'),
    verifier: {
      verifySession: async () => [A],
      verifyNodeEligibility: async () => undefined,
    },
  })
  await other.selectWorkspace({ workspaceId: A, credential })
  expect(other.currentScope().accountId).not.toBe(s.identity.currentScope().accountId)
  const stranger = createDeviceLocalAgent({
    dataDir: join(s.dataDir, 'other-owner'),
    storePath: join(s.dataDir, 'local-agent', 'conversations.sqlite'),
    credentialStore: s.vault,
    host: () => undefined,
    roamTurns: standInEngine(),
    authorizeProjectConversations: createProjectConversationAuthorization(other, () => false),
  })
  s.client.useLocalAgent(A, stranger)
  expect(await s.client.listChannels(A)).toEqual([])
  await expect(s.client.getChannel(A, primary.id)).rejects.toThrow()
  await expect(
    s.client.createProjectChannel(A, { projectId: A, title: 'Stolen', idempotencyKey: 'owner' })
  ).rejects.toThrow()
  s.client.useLocalAgent(A, s.port)
  expect((await s.client.listChannels(A))[0]!.id).toBe(primary.id)
  expect(s.network()).toBe(0)
})

test('paired cloud binding never grants local project conversation access', async () => {
  const s = fixture()
  await project(s)
  const primary = (await s.client.listChannels(s.workspace))[0]!
  const scope = s.identity.currentScope()
  await s.identity.bind({
    session: {
      credential: 'opaque-user-session-credential-0000001',
      expiresAt: '2030-01-01T00:00:00.000Z',
      sessionId: '018fc7c8-4a45-7e7c-9b92-3e5eafca4ed1',
    },
    claimed: { ...scope, workspaceId: A },
  })
  s.client.useLocalAgent(A, s.port)
  expect(await s.client.listChannels(A)).toEqual([])
  await expect(s.client.getChannel(A, primary.id)).rejects.toThrow()
  expect(s.identity.identityKind()).toBe('cloud')
  expect(s.network()).toBe(0)
})

test('scope change during admission cannot seed or write project conversations under a stale owner', async () => {
  const s = fixture()
  await s.identity.selectWorkspace({ workspaceId: A, credential })
  s.client.useLocalAgent(A, s.port)
  await project(s, A)
  let release!: () => void, admitted!: () => void
  const waiting = new Promise<void>((resolve) => {
    admitted = resolve
  })
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const authorize = createProjectConversationAuthorization(s.identity, () => false)
  const slow = createDeviceLocalAgent({
    dataDir: s.dataDir,
    credentialStore: s.vault,
    host: () => undefined,
    roamTurns: standInEngine(),
    authorizeProjectConversations: async (workspace) => {
      const access = await authorize(workspace)
      admitted()
      await gate
      return access
    },
  })
  const request = slow.request({ method: 'GET', path: `/v1/workspaces/${A}/channels` })
  await waiting
  s.identity.useDeviceLocal()
  release()
  expect(await request).toMatchObject({ handled: true, status: 403 })
  await s.identity.selectWorkspace({ workspaceId: A, credential })
  expect(await s.client.listChannels(A)).toHaveLength(1)
})

test('legacy direct conversations remain intact and project unsupported operations stay local', async () => {
  const s = fixture()
  const home = await s.client.getWorkspace(s.workspace)
  const direct = await s.client.createDirectAgentTopic(s.workspace, {
    agentId: home.agents[0]!.id,
    title: 'Existing direct',
    idempotencyKey: 'old-direct',
  })
  await project(s)
  const primary = (await s.client.listChannels(s.workspace)).find((c) => c.kind === 'project')!
  const local = s.make()
  expect(
    await local.request({
      method: 'POST',
      path: `/v1/workspaces/${s.workspace}/channels/${primary.id}/unsupported`,
    })
  ).toMatchObject({ handled: true, status: 501 })
  s.client.useLocalAgent(s.workspace, local)
  expect((await s.client.getChannel(s.workspace, direct.channel.id)).channel.title).toBe(
    'Existing direct'
  )
  expect(s.network()).toBe(0)
})

test('retained project ciphertext cannot bypass ownership through native content open or openField', async () => {
  const s = fixture()
  await project(s)
  const primary = (await s.client.listChannels(s.workspace))[0]!
  const body = await s.port.content.seal('retained-project-body', 'body', 'owner-only plaintext')
  await s.port.request({
    method: 'POST',
    path: `/v1/workspaces/${s.workspace}/channels/${primary.id}/messages`,
    body: { messageId: body.messageId, bodySealed: body },
  })
  const seal = { ckv: body.ckv, nonce: body.nonce, ciphertext: body.ciphertext }
  expect(await s.port.content.open(body)).toBe('owner-only plaintext')
  expect(await s.port.content.openField(body.messageId, 'body', seal)).toBe('owner-only plaintext')
  await s.identity.selectWorkspace({ workspaceId: B, credential })
  await expect(s.port.content.open(body)).rejects.toThrow()
  await expect(s.port.content.openField(body.messageId, 'body', seal)).rejects.toThrow()
  await expect(s.port.content.seal(body.messageId, 'body', 'replacement')).rejects.toThrow()
  expect(s.network()).toBe(0)
})

for (const change of ['scope', 'archive', 'cleanup', 'expiry'] as const) {
  test(`project content is rechecked after crypto awaits when ${change} changes`, async () => {
    const s = fixture()
    await s.identity.selectWorkspace({ workspaceId: B, credential })
    s.client.useLocalAgent(B, s.port)
    await project(s, B)
    const primary = (await s.client.listChannels(B))[0]!
    const body = await s.port.content.seal('crypto-race', 'body', 'never return stale plaintext')
    await s.port.request({
      method: 'POST',
      path: `/v1/workspaces/${B}/channels/${primary.id}/messages`,
      body: { messageId: body.messageId, bodySealed: body },
    })
    const authorize = createProjectConversationAuthorization(s.identity, () => false)
    let changed = false
    let changing: Promise<unknown> | undefined
    const racing = createDeviceLocalAgent({
      dataDir: s.dataDir,
      credentialStore: s.vault,
      host: () => undefined,
      roamTurns: standInEngine(),
      authorizeProjectConversations: async (workspace) => {
        const access = await authorize(workspace)
        return {
          scope: access.scope,
          assertCurrent: () => {
            access.assertCurrent()
            if (changed && change === 'cleanup') throw new Error('cleanup pending')
            if (!changed) {
              changed = true
              queueMicrotask(() => {
                if (change === 'scope') s.identity.useDeviceLocal()
                if (change === 'expiry') s.expire()
                if (change === 'archive') changing = s.client.archiveProject(B, A)
              })
            }
          },
        }
      },
    })
    await expect(racing.content.open(body)).rejects.toThrow()
    await changing
    expect(changed).toBe(true)
  })
}

test('an active project retains its required primary chat while ordinary topics can be archived', async () => {
  const s = fixture()
  await project(s)
  const primary = (await s.client.listChannels(s.workspace))[0]!
  expect(
    await s.port.request({
      method: 'DELETE',
      path: `/v1/workspaces/${s.workspace}/channels/${primary.id}`,
      headers: { 'if-match': '1' },
    })
  ).toMatchObject({ handled: true, status: 409 })
  const topic = await s.client.createProjectChannel(s.workspace, {
    projectId: A,
    title: 'Old topic',
    idempotencyKey: 'archive-topic',
  })
  expect(
    await s.port.request({
      method: 'DELETE',
      path: `/v1/workspaces/${s.workspace}/channels/${topic.channel.id}`,
      headers: { 'if-match': '1' },
    })
  ).toMatchObject({ handled: true, status: 200 })
  expect((await s.client.listChannels(s.workspace)).map((c) => c.id)).toEqual([primary.id])
})

test('an optimistic body cannot retain an unbound content fence after being persisted to a project', async () => {
  const s = fixture()
  await project(s)
  const primary = (await s.client.listChannels(s.workspace))[0]!
  const body = await s.port.content.seal(
    'optimistic-project-message',
    'body',
    'pending private draft'
  )
  const opening = s.port.content.open(body)
  // Complete the synchronous storage part of a concurrent post while open is
  // suspended at its first await. This is the same real SQLite append path.
  const store = openLocalAgentStore(join(s.dataDir, 'local-agent', 'conversations.sqlite'))
  const stamp = new Date().toISOString()
  store.appendMessage({
    id: body.messageId,
    channelId: primary.id,
    sender: { kind: 'user', userId: 'fixture-owner' },
    bodySealed: body,
    bodyStatus: null,
    mentions: [],
    replyToMessageId: null,
    threadRootMessageId: null,
    createdAt: stamp,
    updatedAt: stamp,
    idempotencyKey: 'optimistic',
  })
  store.close()
  await s.identity.selectWorkspace({ workspaceId: B, credential })
  await expect(opening).rejects.toThrow()
})

test('native command bridge enforces project route and ciphertext ownership after scope switch', async () => {
  const s = fixture()
  await project(s)
  const invoke = createCommandSurface(s.dataDir, { localAgent: s.port })
  const primary = (await s.client.listChannels(s.workspace))[0]!
  expect(
    await invoke('local_agent_request', {
      method: 'GET',
      path: `/v1/workspaces/${s.workspace}/channels/${primary.id}`,
    })
  ).toMatchObject({ ok: true, value: { handled: true, status: 200 } })
  const body = await s.port.content.seal('bridge-project-message', 'body', 'private bridge text')
  expect(
    await invoke('local_agent_request', {
      method: 'POST',
      path: `/v1/workspaces/${s.workspace}/channels/${primary.id}/messages`,
      body: { messageId: body.messageId, bodySealed: body },
    })
  ).toMatchObject({ ok: true, value: { handled: true, status: 201 } })
  expect(await invoke('local_agent_content', { op: 'open', args: [body] })).toEqual({
    ok: true,
    value: 'private bridge text',
  })
  await s.identity.selectWorkspace({ workspaceId: B, credential })
  expect(
    await invoke('local_agent_request', {
      method: 'GET',
      path: `/v1/workspaces/${B}/messages/${body.messageId}`,
    })
  ).toMatchObject({ ok: true, value: { handled: true, status: 404 } })
  expect(await invoke('local_agent_content', { op: 'open', args: [body] })).toMatchObject({
    ok: false,
  })
  expect(s.network()).toBe(0)
})

const write = (expectedVersion?: number) => ({
  idempotencyKey: crypto.randomUUID(),
  requestId: crypto.randomUUID(),
  ...(expectedVersion === undefined ? {} : { expectedVersion }),
})

test('a project task opens in its project chat with no account', async () => {
  const s = fixture()
  await project(s)
  const chat = (await s.client.listChannels(s.workspace))[0]!
  const { task } = await s.client.createTask(
    s.workspace,
    { title: 'Ship it', objective: 'Ship it', projectId: A },
    write()
  )
  const linked = await s.client.setTaskConversationReferences(
    s.workspace,
    task.id,
    { channelId: chat.id },
    write(task.version)
  )
  expect(linked.task.conversation).toEqual({ channelId: chat.id })
  expect(s.network()).toBe(0)
})

test('a message in the chat of a task waiting for review puts it back in progress', async () => {
  const s = fixture()
  await project(s)
  const chat = (await s.client.listChannels(s.workspace))[0]!
  let { task } = await s.client.createTask(
    s.workspace,
    { title: 'Ship it', objective: 'Ship it', projectId: A },
    write()
  )
  const link = { channelId: chat.id }
  task = (
    await s.client.setTaskConversationReferences(s.workspace, task.id, link, write(task.version))
  ).task
  task = (await s.client.startTask(s.workspace, task.id, write(task.version))).task
  task = (await s.client.reviewTask(s.workspace, task.id, write(task.version))).task
  const posted = await s.port.request({
    method: 'POST',
    path: `/v1/workspaces/${s.workspace}/channels/${chat.id}/messages`,
    body: { messageId: 'reply', bodySealed: await s.port.content.seal('reply', 'body', 'Not yet') },
  })
  expect(posted).toMatchObject({ handled: true, status: 201 })
  expect((await s.client.getTask(s.workspace, task.id)).task).toMatchObject({
    lifecycleState: 'in_progress',
    version: task.version + 1,
  })
})
