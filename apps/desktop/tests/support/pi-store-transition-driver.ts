// One app generation's side of pi-store-transition-live.test.ts: it starts a real pi-host bundle on
// a profile with the desktop shell code of a given checkout (so a released app's own local agent
// drives its own pinned host), runs the requested actions against it, stops it, and prints one
// `RESULT {json}` line. Each action's failure is reported, not thrown, so the test can assert on
// exactly how an incompatible host refuses.
//
//   bun pi-store-transition-driver.ts <input.json>
import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { CHILD_CONCLUSION, LEAD_ANSWER, fakeModelProviderSource } from './fake-model-provider'

export type TransitionTurn = { messageId: string; status: any }
export type TransitionState = {
  channelId?: string
  turns: TransitionTurn[]
  child?: { runtimeSessionId: string; delegationId: string }
  /** A turn left waiting on the person's answer, so the next host must reopen its session. */
  waiting?: TransitionTurn
}
export type TransitionAction =
  | 'setup'
  | 'verify'
  | 'child-run'
  | 'children'
  | 'delegate'
  | 'ask'
  | 'answer'
  | 'resume'
  | `turn:${string}`
export type TransitionInput = {
  /** `<checkout>/apps/desktop/shell/src` whose local agent and host launcher drive the bundle. */
  shellSource: string
  bundle: string
  profile: string
  port: number
  seed: string
  workspace: string
  apiKey: string
  state: TransitionState
  actions: TransitionAction[]
}
export type TransitionOutcome = { action: TransitionAction; ok: boolean; error?: string }
export type TransitionResult = {
  ready: boolean
  notReadyReason?: string
  state: TransitionState
  outcomes: TransitionOutcome[]
  /** The distinct `PI_*` codes the host logged. */
  codes: string[]
  /** The distinct `PI_*` codes the host constructed an error with, logged or not. */
  raised: string[]
}

async function main(input: TransitionInput): Promise<TransitionResult> {
  const from = (path: string) => import(join(input.shellSource, path))
  const { createLocalAgent } = await from('local-agent/service.ts')
  const { openLocalAgentStore } = await from('local-agent/store.ts')
  const { startPiHost } = await from('pi-device/host.ts')
  const { derivePiDeviceIdentity } = await from('pi-device/identity.ts')
  const { deriveLocalPiDevicePairing } = await from('pi-device/local-pairing.ts')

  const seed = Buffer.from(input.seed, 'base64')
  const identity = derivePiDeviceIdentity(seed)
  const pairing = deriveLocalPiDevicePairing(seed, identity)
  const bin = join(input.profile, '..', `bin-${randomUUID()}`)
  mkdirSync(bin, { recursive: true })
  copyFileSync(input.bundle, join(bin, 'pi-host.js'))
  writeFileSync(join(bin, 'fake.js'), fakeModelProviderSource(input.apiKey))
  // Everything the host writes is also kept, so its `PI_*` codes are read whatever the shell of
  // this checkout forwards to its error log. A host can also raise a code it never logs (a session
  // that does not reopen leaves the turn `unknown`), so each `PI_*` error it constructs is noted.
  const output = join(bin, 'output.log')
  writeFileSync(
    join(bin, 'tee.js'),
    `import { appendFileSync } from 'node:fs'
import { format } from 'node:util'
const keep = (text) => { try { appendFileSync(${JSON.stringify(output)}, text) } catch {} }
for (const name of ['log', 'info', 'warn', 'error', 'debug']) {
  const method = console[name].bind(console)
  console[name] = (...args) => { keep(format(...args) + '\\n'); return method(...args) }
}
const NativeError = globalThis.Error
const note = (args) => { if (typeof args[0] === 'string' && /^PI_[A-Z_]+$/.test(args[0])) keep('raised ' + args[0] + '\\n') }
globalThis.Error = new Proxy(NativeError, {
  construct(target, args, newTarget) { note(args); return Reflect.construct(target, args, newTarget) },
  apply(target, self, args) { note(args); return Reflect.apply(target, self, args) },
})
for (const stream of [process.stdout, process.stderr]) {
  const write = stream.write.bind(stream)
  stream.write = (chunk, ...rest) => {
    keep(typeof chunk === 'string' ? chunk : Buffer.from(chunk))
    return write(chunk, ...rest)
  }
}
`
  )
  const wrapper = "import './tee.js'\nimport './fake.js'\nawait import('./pi-host.js')\n"
  writeFileSync(join(bin, 'wrapper.js'), wrapper)
  const logged = new Set<string>()
  const raised = new Set<string>()
  const host = startPiHost({
    bundle: {
      path: join(bin, 'wrapper.js'),
      sha256: createHash('sha256').update(wrapper).digest('hex'),
      storeOwnershipProtocol: 1,
    },
    dataDir: join(input.profile, 'pi-host'),
    keyringHeadFile: join(input.profile, 'desktop-keyring-head.json'),
    port: input.port,
    pairing,
    identity,
    errorLog: (line: string) => {
      for (const code of line.match(/\bPI_[A-Z_]+\b/g) ?? []) logged.add(code)
    },
  })
  for (let tries = 0; tries < 80 && !host.ready(); tries += 1) await Bun.sleep(500)
  const store = openLocalAgentStore(join(input.profile, 'local-agent.sqlite'))
  const running = {
    workspaceId: input.workspace,
    hostOrigin: `http://127.0.0.1:${input.port}`,
    pairing,
    identity,
    ready: () => host.ready(),
    recheck: () => host.recheck(),
  }
  const agent = createLocalAgent({
    store,
    scope: () => ({ identity, pairing }),
    host: () => running,
    keyHost: () => running,
  })
  const state: TransitionState = structuredClone(input.state)
  const outcomes: TransitionOutcome[] = []
  const v1 = `/v1/workspaces/${input.workspace}`
  const request = async (method: string, path: string, body?: unknown, headers = {}) => {
    const answer = (await agent.request({
      method,
      path,
      headers,
      ...(body === undefined ? {} : { body }),
    })) as { status: number; body: any }
    if (answer.status >= 400)
      throw new Error(
        `${method} ${path.replace(input.workspace, ':ws')}: ${answer.status} ${JSON.stringify(answer.body?.error ?? answer.body?.code ?? '')}`
      )
    return answer
  }
  const fail = (message: string): never => {
    throw new Error(message)
  }

  async function runTurn(prompt: string, until = ['completed', 'failed']): Promise<TransitionTurn> {
    const messageId = randomUUID()
    const bodySealed = await agent.content.seal(messageId, 'prompt', prompt)
    await request(
      'POST',
      `${v1}/channels/${state.channelId}/messages`,
      { messageId, bodySealed, leadTurn: true },
      { 'idempotency-key': `post-${messageId}` }
    )
    let status = (await agent.invoke('turns', 'prepare', [messageId])).leadTurn
    if (status?.state !== 'prepared')
      fail(
        `prepare ${status?.state}: ${JSON.stringify(status?.error ?? status?.reason ?? status?.availability ?? null)}`
      )
    status = (await agent.invoke('turns', 'start', [messageId, status])).leadTurn
    status = await settle(messageId, status, until)
    if (status.state !== until[0])
      fail(`turn ${status.state}: ${JSON.stringify(status.error ?? status.failure ?? null)}`)
    return { messageId, status }
  }

  async function settle(messageId: string, initial: any, until: readonly string[]) {
    let status = initial
    for (let tries = 0; tries < 60 && !until.includes(status.state); tries += 1) {
      await Bun.sleep(500)
      status = (await agent.invoke('turns', 'status', [messageId, status])).leadTurn
    }
    return status
  }

  async function conversation(): Promise<string[]> {
    const listed = await request('GET', `${v1}/channels/${state.channelId}/messages?limit=50`)
    return Promise.all(
      listed.body.messages
        .filter((message: any) => message.sender.kind === 'agent' && message.bodySealed)
        .map((message: any) => agent.content.open(message.bodySealed))
    )
  }

  const actions: Record<string, (argument: string) => Promise<void>> = {
    async setup() {
      const created = await request('POST', `/workspaces/${input.workspace}/provider-keys`, {
        provider: 'openai',
        idempotencyKey: 'transition-key-0001',
        secret: input.apiKey,
      })
      const credential = created.body.connection
      const models = (method: string, ...args: unknown[]) =>
        agent.invoke('models', method, [input.workspace, ...args])
      const connection = (
        await models('createModelConnection', {
          credentialRef: credential.credentialId,
          credentialRevision: credential.revision,
          idempotencyKey: 'transition-conn-0001',
        })
      ).connection
      const choice = { connectionRef: connection.connectionRef, providerModel: 'gpt-5' }
      await models('setWorkspaceModelDefaults', {
        expectedRevision: 0,
        lead: choice,
        child: choice,
        direct: choice,
        idempotencyKey: 'transition-defaults-0001',
      })
      const lead = (await request('POST', `${v1}/agents/lead`, {})).body.lead
      state.channelId = (
        await request(
          'POST',
          `${v1}/channels`,
          { kind: 'direct_agent', agentId: lead.id },
          { 'idempotency-key': 'transition-channel' }
        )
      ).body.channel.id
    },
    async turn(prompt) {
      state.turns.push(await runTurn(prompt))
    },
    async delegate() {
      const turn = await runTurn('please delegate the ferry research')
      state.turns.push(turn)
      for (let tries = 0; tries < 20 && !state.child; tries += 1) {
        const read = await agent.invoke('turns', 'children', [turn.messageId, turn.status, {}])
        const observed = read.childObservations?.children?.[0]
        if (
          observed?.runtimeSessionId &&
          (await conversation()).some((text) => text.includes(CHILD_CONCLUSION))
        )
          state.child = {
            runtimeSessionId: observed.runtimeSessionId,
            delegationId: observed.delegationId,
          }
        else await Bun.sleep(500)
      }
      if (!state.child) fail('the delegated child did not conclude')
    },
    // A turn whose lead asks a question, left waiting with its session open in the store.
    async ask() {
      // A fresh prompt each time: the scripted provider asks only on a prompt's first request.
      state.waiting = await runTurn(`please ask me which island (${randomUUID()})`, [
        'awaiting_input',
        'completed',
        'failed',
      ])
    },
    // The waiting turn's question answered on this host: its session reopens and the turn resumes.
    async answer() {
      const { messageId, status } = state.waiting ?? fail('no waiting turn')
      const current = (await agent.invoke('turns', 'status', [messageId, status])).leadTurn
      const page = await agent.invoke('events', 'leadTurnEvents', [
        { dispatchId: current.dispatchId, messageId, afterSeq: 0, waitMs: 0 },
      ])
      const asked =
        page.events.find((event: any) => event.kind === 'question.requested') ?? fail('no question')
      await agent.invoke('events', 'answerQuestion', [
        {
          dispatchId: current.dispatchId,
          messageId,
          requestId: asked.payload.requestId,
          answers: [{ questionId: 'island', optionIds: ['vieques'] }],
        },
      ])
      const settled = await settle(messageId, current, ['completed', 'failed'])
      if (settled.state !== 'completed') {
        const after = await agent.invoke('events', 'leadTurnEvents', [
          { dispatchId: current.dispatchId, messageId, afterSeq: 0, waitMs: 0 },
        ])
        fail(
          `turn ${settled.state}: ${JSON.stringify(settled).slice(0, 1500)} events ${JSON.stringify(after).slice(-1500)}`
        )
      }
      state.turns.push({ messageId, status: settled })
      delete state.waiting
    },
    // The waiting turn, already answered elsewhere, settles here without a new answer.
    async resume() {
      const { messageId, status } = state.waiting ?? fail('no waiting turn')
      const settled = await settle(messageId, status, ['completed', 'failed'])
      if (settled.state !== 'completed') fail(`turn ${settled.state}`)
      state.turns.push({ messageId, status: settled })
      delete state.waiting
    },
    // The earlier turns and the conversation, read back through this host.
    async verify() {
      for (const turn of state.turns) {
        const status = (await agent.invoke('turns', 'status', [turn.messageId, turn.status]))
          .leadTurn
        if (status.state !== 'completed') fail(`turn ${turn.messageId} reads ${status.state}`)
      }
      const texts = await conversation()
      const answers = texts.filter((text) => text.includes(LEAD_ANSWER)).length
      // Every turn but the delegating one answers with LEAD_ANSWER; the child concludes once.
      if (answers < state.turns.length - 1)
        fail(`${answers} answers for ${state.turns.length} turns`)
      if (texts.filter((text) => text.includes(CHILD_CONCLUSION)).length !== 1)
        fail('the child conclusion is not in the conversation exactly once')
    },
    // The delegated child's own run, read from the store by its session.
    async 'child-run'() {
      // The second turn is the one that delegated (pi-store-transition-live.test.ts).
      const delegated = state.turns[1] ?? fail('no delegating turn')
      const page = await agent.invoke('events', 'sessionEvents', [
        {
          runtimeSessionId: state.child?.runtimeSessionId ?? fail('no child'),
          messageId: delegated.messageId,
          afterSeq: 0,
          waitMs: 0,
        },
      ])
      if (!JSON.stringify(page.events).includes(CHILD_CONCLUSION))
        fail("the child's run is missing")
    },
    // The delegating turn's children as the Child jobs panel reads them.
    async children() {
      const delegated = state.turns[1] ?? fail('no delegating turn')
      const read = await agent.invoke('turns', 'children', [
        delegated.messageId,
        delegated.status,
        {},
      ])
      const observed = read.childObservations?.children?.[0]
      if (observed?.runtimeSessionId !== state.child?.runtimeSessionId)
        fail(
          `children unavailable (lead turn availability ${JSON.stringify(read.leadTurn?.availability ?? null)})`
        )
    },
  }

  try {
    for (const action of input.actions) {
      const [name, ...rest] = action.split(':')
      try {
        if (!host.ready()) fail(`host not ready: ${host.notReadyReason?.() ?? 'none'}`)
        await actions[name!]!(rest.join(':'))
        outcomes.push({ action, ok: true })
      } catch (error) {
        const code = (error as { code?: unknown }).code
        outcomes.push({
          action,
          ok: false,
          error: `${typeof code === 'string' ? `${code}: ` : ''}${error instanceof Error ? error.message : String(error)}`,
        })
      }
    }
    let written = ''
    try {
      written = readFileSync(output, 'utf8')
    } catch {
      // The host wrote nothing.
    }
    for (const line of written.split('\n'))
      for (const code of line.match(/\bPI_[A-Z_]+\b/g) ?? [])
        (line.startsWith('raised ') ? raised : logged).add(code)
    if (process.env.ADEA_PI_TRANSITION_KEEP_LOGS)
      writeFileSync(join(process.env.ADEA_PI_TRANSITION_KEEP_LOGS, `${randomUUID()}.log`), written)
    return {
      ready: host.ready(),
      ...(host.notReadyReason?.() ? { notReadyReason: host.notReadyReason() } : {}),
      state,
      outcomes,
      codes: [...logged].toSorted(),
      raised: [...raised].toSorted(),
    }
  } finally {
    await host.stop()
    store.close()
    rmSync(bin, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const input = JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as TransitionInput
  const result = await main(input)
  console.log(`RESULT ${JSON.stringify(result)}`)
  process.exit(0)
}
