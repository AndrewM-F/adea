// A durable lead turn on the real Pi host bundle with no account: the only fake is the model
// provider, scripted on the host's own fetch. Gated: it runs only when ADEA_PI_HOST_BUNDLE names a
// pi-host bundle built from a Control Plane that composes the production lead and the Octy v2 lead profile (workspace-v9.1.1
// or later), because the bundle is not part of this repository.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createLocalAgent } from '../shell/src/local-agent/service'
import { openLocalAgentStore } from '../shell/src/local-agent/store'
import { type PiHostState, startPiHost } from '../shell/src/pi-device/host'
import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import { deriveLocalPiDevicePairing } from '../shell/src/pi-device/local-pairing'
import {
  CHILD_CONCLUSION,
  LEAD_ANSWER,
  fakeModelProviderSource,
} from './support/fake-model-provider'

const bundle = process.env.ADEA_PI_HOST_BUNDLE
const live = bundle ? describe : describe.skip
// A child's own thread (its run read over the relay, and replies to it) needs a host that serves
// `pi-durable.lead.child-message` (Control Plane !54); an older bundle skips those checks.
const childThread =
  bundle && readFileSync(bundle, 'utf8').includes('pi-durable.lead.child-message')
    ? test
    : test.skip

const API_KEY = 'sk-live-test-key'
const PORT = 3293
const READINESS_REASON = new Set([
  'PI_HOST_DATA_DIRECTORY_NOT_PRIVATE',
  'PI_HOST_OWNER_RECORD_MALFORMED',
  'PI_HOST_PORT_IN_USE',
  'PI_HOST_STORE_HELD',
  'PI_HOST_STORE_INSPECTION_UNAVAILABLE',
])

type ReadinessExit = { attempt: number; code?: number; reason?: string }

function readinessReason(reason: string | undefined): string {
  const code = reason?.split(':', 1)[0] ?? ''
  return READINESS_REASON.has(code) ? code : reason ? 'unrecognized' : 'none'
}

function readinessSummary(
  states: readonly PiHostState[],
  reason: string | undefined,
  exits: readonly ReadinessExit[] = []
): string {
  const history = exits.slice(-4).map(({ attempt, code, reason: exitReason }) => {
    const status =
      typeof code === 'number' && Number.isSafeInteger(code) && code >= 0 && code <= 255
        ? code
        : 'unknown'
    return `${attempt}:${status}/${readinessReason(exitReason)}`
  })
  return `states=${states.join(' → ') || 'none'}; reason=${readinessReason(reason)}${history.length ? `; exits=${history.join(', ')}` : ''}`
}

test('Pi host readiness summary does not include raw diagnostic detail', () => {
  expect(
    readinessSummary(['running', 'store_held'], 'PI_HOST_STORE_HELD: fixture-private-marker')
  ).toBe('states=running → store_held; reason=PI_HOST_STORE_HELD')
  expect(readinessSummary([], 'fixture-private-marker')).toBe('states=none; reason=unrecognized')
  expect(
    readinessSummary([], undefined, [
      { attempt: 1, code: 0 },
      { attempt: 2, code: 7 },
      { attempt: 3, code: 143, reason: 'PI_HOST_STORE_HELD: fixture-private-marker' },
      { attempt: 4, code: Number.NaN, reason: 'fixture-private-marker' },
      { attempt: 5, code: 42 },
    ])
  ).toBe(
    'states=none; reason=none; exits=2:7/none, 3:143/PI_HOST_STORE_HELD, 4:unknown/unrecognized, 5:42/none'
  )
})

live('a durable lead turn on the real Pi host, with no account', () => {
  let dir = ''
  let stop = () => {}
  let agent: ReturnType<typeof createLocalAgent>
  let workspace = ''
  let channelId = ''

  const request = async (method: string, path: string, body?: unknown, headers = {}) =>
    (await agent.request({ method, path, headers, ...(body === undefined ? {} : { body }) })) as {
      handled: true
      status: number
      body: any
    }
  const v1 = () => `/v1/workspaces/${workspace}`
  let delegated: { messageId: string; status: any } | undefined

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'local-agent-live-'))
    copyFileSync(bundle!, join(dir, 'pi-host.js'))
    writeFileSync(join(dir, 'fake.js'), fakeModelProviderSource(API_KEY))
    const wrapper = "import './fake.js'\nawait import('./pi-host.js')\n"
    writeFileSync(join(dir, 'wrapper.js'), wrapper)
    const seed = randomBytes(32)
    const identity = derivePiDeviceIdentity(seed)
    const pairing = deriveLocalPiDevicePairing(seed, identity)
    const states: PiHostState[] = []
    const exits: ReadinessExit[] = []
    let attempt = 0
    const host: ReturnType<typeof startPiHost> = startPiHost({
      bundle: {
        path: join(dir, 'wrapper.js'),
        sha256: createHash('sha256').update(wrapper).digest('hex'),
      },
      dataDir: join(dir, 'data'),
      keyringHeadFile: join(dir, 'desktop-keyring-head.json'),
      port: PORT,
      pairing,
      identity,
      onState: (state) => {
        if (states.at(-1) === state) return
        if (states.length === 8) states.shift()
        states.push(state)
        if (state === 'running') attempt += 1
        if (state === 'exited') {
          if (exits.length === 4) exits.shift()
          exits.push({ attempt, code: host.lastExitCode?.(), reason: host.notReadyReason?.() })
        }
      },
    })
    stop = () => host.stop()
    for (let tries = 0; tries < 80 && !host.ready(); tries += 1)
      await new Promise((resolve) => setTimeout(resolve, 500))
    if (!host.ready())
      throw new Error(
        `Pi host did not become ready: ${readinessSummary(states, host.notReadyReason?.(), exits)}`
      )
    workspace = randomUUID()
    const running = {
      workspaceId: workspace,
      hostOrigin: `http://127.0.0.1:${PORT}`,
      pairing,
      identity,
      ready: () => host.ready(),
      recheck: () => host.recheck(),
    }
    agent = createLocalAgent({
      store: openLocalAgentStore(':memory:'),
      scope: () => ({ identity, pairing }),
      host: () => running,
      keyHost: () => running,
    })
  }, 60_000)

  afterAll(() => {
    stop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  async function runTurn(
    prompt: string,
    onTick?: (status: any, messageId: string) => Promise<void>
  ) {
    const messageId = randomUUID()
    const bodySealed = await agent.content.seal(messageId, 'prompt', prompt)
    const posted = await request(
      'POST',
      `${v1()}/channels/${channelId}/messages`,
      { messageId, bodySealed, leadTurn: true },
      { 'idempotency-key': `post-${messageId}` }
    )
    expect(posted.status).toBe(201)
    let status = ((await agent.invoke('turns', 'prepare', [messageId])) as any).leadTurn
    expect(JSON.stringify(status)).toContain('prepared')
    status = ((await agent.invoke('turns', 'start', [messageId, status])) as any).leadTurn
    for (let tries = 0; tries < 60 && !['completed', 'failed'].includes(status.state); tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 500))
      status = ((await agent.invoke('turns', 'status', [messageId, status])) as any).leadTurn
      await onTick?.(status, messageId)
    }
    return { messageId, status }
  }

  test('a provider key, a connection and a default model need no account', async () => {
    const created = await request('POST', `/workspaces/${workspace}/provider-keys`, {
      provider: 'openai',
      idempotencyKey: 'live-key-create-0001',
      secret: API_KEY,
    })
    expect(created.status).toBe(201)
    expect(JSON.stringify(created.body)).not.toContain(API_KEY)
    const listed = await request('GET', `/workspaces/${workspace}/provider-keys`)
    expect(listed.body).toMatchObject({ canManage: true })
    const credential = created.body.connection
    const models = (method: string, ...args: unknown[]) =>
      agent.invoke('models', method, [workspace, ...args]) as Promise<any>
    const connection = (
      await models('createModelConnection', {
        credentialRef: credential.credentialId,
        credentialRevision: credential.revision,
        idempotencyKey: 'live-conn-create-0001',
      })
    ).connection
    const choice = { connectionRef: connection.connectionRef, providerModel: 'gpt-5' }
    const defaults = await models('setWorkspaceModelDefaults', {
      expectedRevision: 0,
      lead: choice,
      child: choice,
      direct: choice,
      idempotencyKey: 'live-defaults-0001',
    })
    expect(defaults.defaults.lead).toEqual(choice)
    const lead = (await request('POST', `${v1()}/agents/lead`, {})).body.lead
    channelId = (
      await request(
        'POST',
        `${v1()}/channels`,
        { kind: 'direct_agent', agentId: lead.id },
        { 'idempotency-key': 'live-channel' }
      )
    ).body.channel.id
  }, 60_000)

  test('a turn completes and its sealed answer opens in the conversation', async () => {
    const { status } = await runTurn('hello octy')
    expect(status.state).toBe('completed')
    const listed = await request('GET', `${v1()}/channels/${channelId}/messages?limit=20`)
    const answer = listed.body.messages.find((message: any) => message.sender.kind === 'agent')
    expect(await agent.content.open(answer.bodySealed)).toContain(LEAD_ANSWER)
  }, 60_000)

  test('a question the lead asks is answered from the Agent view and the turn resumes', async () => {
    let answered = false
    const { status } = await runTurn('please ask me which island', async (current, messageId) => {
      if (current.state !== 'awaiting_input' || answered) return
      const page = (await agent.invoke('events', 'leadTurnEvents', [
        { dispatchId: current.dispatchId, messageId, afterSeq: 0, waitMs: 0 },
      ])) as any
      const asked = page.events.find((event: any) => event.kind === 'question.requested')
      if (!asked) return
      await agent.invoke('events', 'answerQuestion', [
        {
          dispatchId: current.dispatchId,
          messageId,
          requestId: asked.payload.requestId,
          answers: [{ questionId: 'island', optionIds: ['vieques'] }],
        },
      ])
      answered = true
    })
    expect(answered).toBe(true)
    expect(status.state).toBe('completed')
  }, 90_000)
  test('a child the lead delegates to runs on this machine and its conclusion joins the conversation', async () => {
    const { messageId, status } = await runTurn('please delegate the ferry research')
    expect(status.state).toBe('completed')
    delegated = { messageId, status }
    const conclusions = async () => {
      const listed = await request('GET', `${v1()}/channels/${channelId}/messages?limit=50`)
      const opened = await Promise.all(
        listed.body.messages
          .filter((message: any) => message.sender.kind === 'agent' && message.bodySealed)
          .map((message: any) => agent.content.open(message.bodySealed))
      )
      return opened.filter((text) => String(text).includes(CHILD_CONCLUSION))
    }
    // Observing the turn's children (the Child jobs panel's read) delivers a finished child.
    for (let tries = 0; tries < 20 && (await conclusions()).length === 0; tries += 1) {
      await agent.invoke('turns', 'children', [messageId, status, {}])
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    expect(await conclusions()).toHaveLength(1)
  }, 90_000)

  childThread(
    "a child's own run opens in its thread, and a finished child takes no reply",
    async () => {
      const { messageId, status } = delegated!
      const read = (await agent.invoke('turns', 'children', [messageId, status, {}])) as any
      const child = read.childObservations.children[0]
      expect(child.runtimeSessionId).toMatch(/^ses_/)
      // The child's page is sealed under the lead turn's prompt message and opened here.
      const page = (await agent.invoke('events', 'sessionEvents', [
        { runtimeSessionId: child.runtimeSessionId, messageId, afterSeq: 0, waitMs: 0 },
      ])) as any
      expect(page.events.length).toBeGreaterThan(0)
      expect(JSON.stringify(page.events)).toContain(CHILD_CONCLUSION)
      // The child has finished, so a reply is refused rather than starting a run.
      const reply = agent.invoke('events', 'messageChild', [
        {
          dispatchId: status.dispatchId,
          delegationId: child.delegationId,
          messageId,
          requestId: `pi-child-message:${randomBytes(16).toString('hex')}`,
          text: 'Also check the evening ferry.',
        },
      ])
      await expect(reply).rejects.toThrow('PI_CHILD_NOT_RUNNING')
    },
    60_000
  )
})
