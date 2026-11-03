// A durable lead turn on the real Pi host bundle with no account: the only fake is the model
// provider, scripted on the host's own fetch. Gated: it runs only when ADEA_PI_HOST_BUNDLE names a
// pi-host bundle built from a Control Plane that composes the production lead (workspace-v8.0.1
// or later), because the bundle is not part of this repository.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createLocalAgent } from '../shell/src/local-agent/service'
import { openLocalAgentStore } from '../shell/src/local-agent/store'
import { startPiHost } from '../shell/src/pi-device/host'
import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import { deriveLocalPiDevicePairing } from '../shell/src/pi-device/local-pairing'

const bundle = process.env.ADEA_PI_HOST_BUNDLE
const live = bundle ? describe : describe.skip

const API_KEY = 'sk-live-test-key'
const PORT = 3293

/** Runs before the host: answers OpenAI's model list and one streamed response, nothing else. */
const FAKE_PROVIDER = `
const real = globalThis.fetch
globalThis.fetch = async (url, options) => {
  const request = new Request(url, options)
  const { origin, pathname } = new URL(request.url)
  if (origin === 'https://api.openai.com' && pathname === '/v1/models') {
    if (request.headers.get('authorization') !== 'Bearer ${API_KEY}') return new Response(null, { status: 401 })
    return Response.json({ object: 'list', data: ['gpt-5', 'gpt-5-mini'].map((id) => ({ id, object: 'model' })) })
  }
  if (origin === 'https://api.openai.com' && pathname === '/v1/responses') {
    const body = await request.json()
    const prompt = body.input?.[0]?.content?.[0]?.text ?? ''
    globalThis.__sends ??= new Map()
    const sends = (globalThis.__sends.get(prompt) ?? 0) + 1
    globalThis.__sends.set(prompt, sends)
    const call = sends > 1 ? undefined : /ask me/.test(prompt)
      ? { name: 'ask_user', arguments: { questions: [{ id: 'island', prompt: 'Which island?', options: [{ id: 'culebra', label: 'Culebra' }, { id: 'vieques', label: 'Vieques' }] }] } }
      : undefined
    const text = 'Local durable answer from the device Pi host.\\n'
    const item = call
      ? { type: 'function_call', id: 'fc_live', status: 'completed', name: call.name, call_id: 'call_live', arguments: JSON.stringify(call.arguments) }
      : { type: 'message', id: 'msg_live', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }
    const events = [
      { type: 'response.created', response: { id: 'resp_live', status: 'in_progress' } },
      { type: 'response.output_item.added', output_index: 0, item: call ? { ...item, arguments: '' } : { ...item, content: [] } },
      ...(call
        ? [
            { type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: item.arguments },
            { type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: item.arguments },
          ]
        : [{ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: text }]),
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp_live', status: 'completed', output: [item], usage: { input_tokens: 5, output_tokens: 3, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } },
    ]
    return new Response(events.map((event) => 'event: ' + event.type + '\\ndata: ' + JSON.stringify(event) + '\\n\\n').join(''), { headers: { 'content-type': 'text/event-stream' } })
  }
  if (/^https?:\\/\\/(127\\.0\\.0\\.1|localhost)/.test(request.url)) return real(url, options)
  throw new Error('LIVE_TEST_UNEXPECTED_EGRESS:' + origin + pathname)
}
`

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

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'local-agent-live-'))
    copyFileSync(bundle!, join(dir, 'pi-host.js'))
    writeFileSync(join(dir, 'fake.js'), FAKE_PROVIDER)
    const wrapper = "import './fake.js'\nawait import('./pi-host.js')\n"
    writeFileSync(join(dir, 'wrapper.js'), wrapper)
    const seed = randomBytes(32)
    const identity = derivePiDeviceIdentity(seed)
    const pairing = deriveLocalPiDevicePairing(seed, identity)
    const host = startPiHost({
      bundle: {
        path: join(dir, 'wrapper.js'),
        sha256: createHash('sha256').update(wrapper).digest('hex'),
      },
      dataDir: join(dir, 'data'),
      port: PORT,
      pairing,
      identity,
      onState: () => {},
    })
    stop = () => host.stop()
    for (let tries = 0; tries < 80 && !host.ready(); tries += 1)
      await new Promise((resolve) => setTimeout(resolve, 500))
    expect(host.ready()).toBe(true)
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
    expect(status.state).toBe('prepared')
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
      connectorRef: 'openai-live',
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
    expect(await agent.content.open(answer.bodySealed)).toContain('Local durable answer')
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
})
