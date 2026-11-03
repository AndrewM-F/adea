import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createInMemoryVaultKeyStore } from '../shell/src/dev-runtime/vault'
import { createCommandSurface } from '../shell/src/commands'
import { createDeviceLocalAgent } from '../shell/src/local-agent'
import { openLocalAgentStore, LocalStoreConflict } from '../shell/src/local-agent/store'
import { progressOf, recordLeadStep } from '../shell/src/local-agent/lead-record'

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

  test('refuses an edit made against a stale version', () => {
    const store = openLocalAgentStore(join(tempDir(), 'c.sqlite'))
    expect(() => store.editMessage('missing', 1, {} as never, '2026-11-03T00:00:00.000Z')).toThrow(
      LocalStoreConflict
    )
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
  test('say the local agent is unavailable and leave requests to Adea when there is none', async () => {
    const invoke = createCommandSurface(tempDir())
    expect(await invoke('local_agent_state')).toEqual({ ok: true, value: { available: false } })
    expect(
      await invoke('local_agent_request', { method: 'GET', path: `${base}/channels` })
    ).toEqual({ ok: true, value: { handled: false } })
    expect(await invoke('local_agent_content', { op: 'seal', args: [] })).toMatchObject({
      ok: false,
    })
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
    expect(await invoke('local_agent_state')).toMatchObject({ ok: true })
  })
})
