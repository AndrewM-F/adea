// An ACP harness whose process ends on its own (crashed, killed) ends its run, on the real host.
//
// A Dev session runs a structured harness (OpenCode over ACP) through `dev.harness.acpConnect` and
// the stdio ACP driver. When that process is killed mid-stream:
// - the turn it was streaming ends, with the transcript kept (the driver answers it as failed);
// - the connection is recorded `closed`, with the reason, and refuses every later prompt;
// - the run ends `disconnected` with that detail, with `run.disconnected` and
//   `session.disconnected` on the session's stream, as an observed PTY exit records;
// - a follow-up is refused at once with a clear error, not queued as "Delivery unconfirmed";
// - a new `dev.harness.acpConnect` starts a fresh harness, and a launch on it runs.
// A restarted app finds the connections an earlier process left live: they close and their runs
// end the same way (the ACP counterpart of the terminal census).
// The harness is a stand-in script under Adea's own Bun; no real vendor harness runs.
import { describe, expect, test } from 'bun:test'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  devCommandProofMessage,
  type AcpConnection,
  type DevCommand,
  type DevReply,
  type HarnessRun,
  type Scope,
} from '../../../packages/types/src/dev-runtime'
import { createOwnerApprovalVerifier } from '../shell/src/dev-runtime/authority'
import { createInMemoryVaultKeyStore } from '../shell/src/dev-runtime/vault'
import { createChannelAuthority } from '../shell/src/dev-runtime/channel/authority'
import {
  createDesktopIdentityAuthority,
  type DesktopIdentityVerifier,
} from '../shell/src/dev-runtime/channel/identity'
import { createChannelGateway } from '../shell/src/dev-runtime/channel/server'
import { createDevRuntimeHost, type DevRuntimeHost } from '../shell/src/dev-runtime'
import {
  ACP_HARNESS_NOT_RUNNING_AT_START,
  type AcpLaneDriver,
} from '../shell/src/dev-runtime/harness/acp-lane'
import { createStdioAcpDriver } from '../shell/src/dev-runtime/harness/acp-stdio-driver'
import type { WorktreeService } from '../shell/src/dev-runtime/worktrees/service'
import { commandFor, errorOf, okValue } from './fixtures/dev-runtime-commands'

const SHELL_HOST = '127.0.0.1'
const SHELL_PORT = 4829
const SHELL_ORIGIN = `http://${SHELL_HOST}:${SHELL_PORT}`

const SCOPE_A: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

const SESSION = {
  credential: 'c'.repeat(43),
  sessionId: 'sess-acpexit-0000-0001',
  expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
}

const WORKTREE_ID = '00000000-0000-4000-8000-0000000000bb'
const PROJECT_ID = '00000000-0000-4000-8000-0000000000aa'
const REPO_ID = '00000000-0000-4000-8000-0000000000ab'
const INSTALLATION_ID = '00000000-0000-4000-8000-0000000000c1'

function fakeCloudVerifier(): DesktopIdentityVerifier {
  return {
    async verifySession() {
      return [SCOPE_A.workspaceId]
    },
    async verifyNodeEligibility() {
      return
    },
  }
}

/** Worktree stand-in whose canonical root is the test's own folder. */
function fakeWorktreeService(root: string): WorktreeService {
  return {
    getWorktree: (scope: Scope, worktreeId: string) => ({
      id: worktreeId,
      scope,
      projectId: PROJECT_ID,
      repoId: REPO_ID,
      canonicalRoot: root,
      rootIdentity: { device: '1', inode: '2', mtimeNs: '3', size: '4' },
      generation: 1,
      lifecycle: 'ready',
    }),
  } as unknown as WorktreeService
}

/**
 * A stand-in ACP harness: answers the handshake, and on a prompt writes its pid, streams the start
 * of a reply and then never finishes the turn, so it is mid-stream until it is killed. A prompt
 * that says "please answer" is answered in full instead.
 */
function harnessScript(pidFile: string): string {
  return `
const { appendFileSync } = require('node:fs')
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
let buffer = ''
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let i
  while ((i = buffer.indexOf('\\n')) >= 0) {
    const m = JSON.parse(buffer.slice(0, i)); buffer = buffer.slice(i + 1)
    if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1 } })
    else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: 's1' } })
    else if (m.method === 'session/prompt' && JSON.stringify(m.params).includes('please answer')) {
      appendFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n')
      send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', messageId: 'm2', content: { type: 'text', text: 'Back and ready' } } } })
      send({ id: m.id, result: { stopReason: 'end_turn' } })
    }
    else if (m.method === 'session/prompt') {
      send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'Working on it' } } } })
      appendFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n')
    }
  }
})
setInterval(() => {}, 1000)
`
}

/** Seeds one OpenCode installation that speaks ACP into the discovery inventory. */
function seedAcpInstallation(dataDir: string, executable: string): void {
  const entry = {
    id: INSTALLATION_ID,
    scope: SCOPE_A,
    family: 'opencode',
    displayName: 'OpenCode (ACP)',
    driverId: 'local-executable',
    driverVersion: '1',
    provenance: 'user_managed',
    executableIdentity: executable,
    executableLabel: 'opencode',
    protocol: 'acp',
    acpAvailability: 'available',
    acpVersion: '1',
    version: '2.4.1',
    auth: 'ready',
    health: 'healthy',
    compatibility: 'compatible',
    capabilities: ['native', 'acp', 'models'],
    sessionOperations: ['session.new'],
    entitlementHints: ['user_managed'],
    limitations: [],
    transport: 'direct_local',
    models: [],
    observedAt: new Date().toISOString(),
    generation: 1,
  }
  const dir = join(dataDir, 'dev-runtime', 'discovery')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(
    join(dir, 'inventory.json'),
    JSON.stringify({
      schemaVersion: 1,
      savedAt: new Date().toISOString(),
      records: [{ kind: 'connection', entry }],
    })
  )
}

type Channel = { execute(command: DevCommand): Promise<DevReply> }

/** Boots the full host composition (no terminal runtime) on `dataDir`. */
async function boot(dataDir: string, acpDriver: AcpLaneDriver, root: string) {
  const stateDir = join(dataDir, 'desktop-state')
  if (!existsSync(join(stateDir, 'device.key'))) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(stateDir, 'device.key'), randomBytes(32), { mode: 0o600 })
  }
  const identity = createDesktopIdentityAuthority({
    dataDir,
    verifier: fakeCloudVerifier(),
    readSession: () => SESSION,
  })
  const authority = createChannelAuthority({
    shellHost: SHELL_HOST,
    shellOrigin: SHELL_ORIGIN,
    authorizeCommand: async (command) => {
      identity.assertCommandScope(command.scope)
      await identity.ensureNodeEligible()
    },
  })
  const gateway = createChannelGateway({
    authority,
    invoke: async () => ({ ok: true, value: null }),
    shellOrigin: SHELL_ORIGIN,
  })
  await identity.bind({ session: SESSION, claimed: SCOPE_A })
  const host: DevRuntimeHost = createDevRuntimeHost({
    credentialStore: createInMemoryVaultKeyStore(),
    authority,
    gateway,
    dataDir,
    scope: identity.currentScope(),
    identity,
    approvalVerifier: createOwnerApprovalVerifier({ dataDir }),
    runtimeRoot: join(dataDir, 'dev-runtime', 'runtime'),
    runLsof: () => Promise.resolve(''),
    resolveDns: () => Promise.resolve([]),
    worktreeService: fakeWorktreeService(root),
    acpDriver,
  })
  mkdirSync(join(dataDir, 'dev-runtime', 'runtime'), { recursive: true })
  const handshakeReply = authority.handshake(
    {
      schemaVersion: 1,
      method: 'dev.runtime.handshake.v1',
      requestId: randomUUID(),
      bootstrap: authority.issueLaunchBootstrap(),
      supportedProtocolVersions: ['1'],
      nonce: randomBytes(24).toString('base64url'),
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
    },
    { trusted: true }
  )
  if (!handshakeReply.ok) throw new Error('handshake failed')
  const secret = Buffer.from(handshakeReply.clientSecret, 'base64url')
  const { channelId, clientCredentialId } = handshakeReply
  const channel: Channel = {
    execute: (command) =>
      authority.execute(
        {
          channelId,
          clientCredentialId,
          command,
          proof: createHmac('sha256', secret)
            .update(devCommandProofMessage({ channelId, clientCredentialId, command }))
            .digest('base64url'),
        },
        { trusted: true }
      ),
  }
  return { host, channel }
}

function sessionResource(session: { id: string; generation: number }) {
  return { kind: 'runtime_session', id: session.id, generation: session.generation }
}

async function currentSession(
  channel: Channel,
  id: string
): Promise<{ id: string; generation: number }> {
  const page = okValue(
    await channel.execute(commandFor('dev.session.list', SCOPE_A, {}))
  ) as unknown as { items: Array<{ id: string; generation: number }> }
  const found = page.items.find((entry) => entry.id === id)
  if (!found) throw new Error(`session ${id} is not listed`)
  return found
}

async function connect(channel: Channel, sessionId: string): Promise<AcpConnection> {
  const session = await currentSession(channel, sessionId)
  return okValue(
    await channel.execute(
      commandFor(
        'dev.harness.acpConnect',
        SCOPE_A,
        {
          runtimeSessionId: session.id,
          expectedGeneration: session.generation,
          harnessInstallationId: INSTALLATION_ID,
        },
        { resource: sessionResource(session) }
      )
    )
  ) as unknown as AcpConnection
}

async function launch(channel: Channel, sessionId: string, initialPrompt?: string) {
  const session = await currentSession(channel, sessionId)
  return okValue(
    await channel.execute(
      commandFor(
        'dev.session.launchHarness',
        SCOPE_A,
        {
          runtimeSessionId: session.id,
          expectedGeneration: session.generation,
          harnessInstallationId: INSTALLATION_ID,
          agentProfileId: 'profile-1',
          agentProfileVersion: 1,
          ...(initialPrompt !== undefined ? { initialPrompt } : {}),
        },
        { resource: sessionResource(session) }
      )
    )
  ) as unknown as HarnessRun
}

async function runsOf(channel: Channel, sessionId: string): Promise<HarnessRun[]> {
  const page = okValue(
    await channel.execute(
      commandFor('dev.harness.runs', SCOPE_A, { runtimeSessionId: sessionId, limit: 20 })
    )
  ) as unknown as { items: HarnessRun[] }
  return page.items
}

async function connectionsOf(channel: Channel, sessionId: string): Promise<AcpConnection[]> {
  const page = okValue(
    await channel.execute(
      commandFor('dev.harness.acpConnections', SCOPE_A, { runtimeSessionId: sessionId })
    )
  ) as unknown as { items: AcpConnection[] }
  return page.items
}

async function createSession(host: DevRuntimeHost, channel: Channel) {
  host.projectSession?.upsertProject({
    id: PROJECT_ID,
    scope: SCOPE_A,
    repoIds: [REPO_ID],
    lifecycle: 'ready',
    version: 1,
  })
  return okValue(
    await channel.execute(
      commandFor('dev.session.create', SCOPE_A, {
        projectId: PROJECT_ID,
        repoId: REPO_ID,
        worktreeId: WORKTREE_ID,
      })
    )
  ) as unknown as { id: string; generation: number }
}

async function waitFor(probe: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (!(await probe())) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function folders() {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-acp-exit-'))
  const root = join(dataDir, 'worktree')
  mkdirSync(root, { recursive: true })
  const script = join(dataDir, 'opencode-acp.js')
  const pidFile = join(dataDir, 'harness.pid')
  writeFileSync(script, harnessScript(pidFile))
  seedAcpInstallation(dataDir, script)
  const driver = createStdioAcpDriver({
    launchFor: () => ({ argv: [process.execPath, script], env: { PATH: process.env['PATH'] } }),
  })
  const pids = () =>
    existsSync(pidFile)
      ? readFileSync(pidFile, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => Number(line))
      : []
  return { dataDir, root, driver, pids }
}

describe('an ACP harness process that ends on its own', () => {
  test('killed mid-stream: the run ends disconnected, the connection closes and refuses prompts, and a new connection works', async () => {
    const { dataDir, root, driver, pids } = folders()
    const { host, channel } = await boot(dataDir, driver, root)
    try {
      const session = await createSession(host, channel)
      const connection = await connect(channel, session.id)
      expect(connection.state).toBe('ready')
      const run = await launch(channel, session.id, 'Refactor the parser')

      // Mid-stream: the harness took the prompt and streamed the start of its reply.
      await waitFor(() => pids().length === 1)
      await waitFor(async () => (await runsOf(channel, session.id))[0]?.state === 'working')
      const killedAt = Date.now()
      process.kill(pids()[0]!, 'SIGKILL')

      // The run ends with a clear terminal state, not `awaiting_input`.
      await waitFor(async () => {
        const current = (await runsOf(channel, session.id)).find((entry) => entry.id === run.id)
        return current?.state === 'disconnected'
      })
      expect(Date.now() - killedAt).toBeLessThan(5_000)
      const ended = (await runsOf(channel, session.id)).find((entry) => entry.id === run.id)!
      expect(ended.state).toBe('disconnected')
      // The run's own record keeps what was seen as the transition's detail.
      expect(readFileSync(join(dataDir, 'dev-runtime', 'harness', 'runs.jsonl'), 'utf8')).toContain(
        '"detail":"the harness process ended (signal SIGKILL)"'
      )

      // The session's stream says so the way an observed PTY exit does; the turn's text stays.
      const events = host.harness!.events.read(session.id)
      const runEnd = events.find((event) => event.kind === 'run.disconnected')
      expect(runEnd).toMatchObject({ harnessRunId: run.id, source: 'host' })
      expect(runEnd!.payload).toMatchObject({
        harnessRunId: run.id,
        transport: 'acp',
        acpConnectionId: connection.id,
        exitCode: null,
        detail: 'the harness process ended (signal SIGKILL)',
      })
      const sessionEnd = events.find((event) => event.kind === 'session.disconnected')
      expect(sessionEnd).toMatchObject({ harnessRunId: run.id })
      expect(BigInt(sessionEnd!.seq) > BigInt(runEnd!.seq)).toBe(true)
      expect(JSON.stringify(events)).toContain('Working on it')
      // The turn the harness was streaming was answered as failed before the run ended.
      expect(
        events.some(
          (event) =>
            BigInt(event.seq) < BigInt(runEnd!.seq) &&
            JSON.stringify(event.payload).includes('harness process ended')
        )
      ).toBe(true)

      // The connection is closed with its reason, and no longer read as the session's lane.
      const [closed] = (await connectionsOf(channel, session.id)).filter(
        (entry) => entry.id === connection.id
      )
      expect(closed).toMatchObject({
        state: 'closed',
        closeReason: 'the harness process ended (signal SIGKILL)',
      })
      expect(closed!.generation).toBe(connection.generation + 1)
      expect(host.harness!.lane.readyFor(session.id)).toBeUndefined()

      // A prompt to the dead connection is refused with the reason, at its old or new generation.
      for (const expectedGeneration of [connection.generation, closed!.generation]) {
        const refused = await host.harness!.lane.deliverPrompt({
          acpConnectionId: connection.id,
          expectedGeneration,
          runtimeSessionId: session.id,
          harnessRunId: run.id,
          prompt: 'are you there?',
        })
        expect(refused).toMatchObject({ ok: false, code: 'invalid_state' })
        expect(refused.ok ? '' : refused.message).toContain('the harness process ended')
      }

      // A follow-up fails visibly at once instead of waiting as "Delivery unconfirmed".
      const live = await currentSession(channel, session.id)
      const followUp = (body: Record<string, unknown>) =>
        channel.execute(
          commandFor(
            'dev.session.followUps',
            SCOPE_A,
            { runtimeSessionId: live.id, expectedGeneration: live.generation, ...body },
            { resource: sessionResource(live), idempotencyKey: randomUUID() }
          )
        )
      const queue = okValue(await followUp({ action: 'read' })) as unknown as {
        version: number
        delivery: string
        items: unknown[]
      }
      expect(queue.delivery).not.toBe('ready')
      const enqueued = await followUp({
        action: 'enqueue',
        expectedVersion: queue.version,
        messageId: 'msg-after-exit',
        text: 'Are you still there?',
      })
      expect(errorOf(enqueued)).toMatchObject({
        code: 'invalid_state',
        message: 'follow-ups require a live harness run',
      })
      const after = okValue(await followUp({ action: 'read' })) as unknown as { items: unknown[] }
      expect(after.items).toEqual([])

      // A new connection starts a fresh harness, and a launch on it runs there.
      const fresh = await connect(channel, session.id)
      expect(fresh.id).not.toBe(connection.id)
      expect(fresh.state).toBe('ready')
      expect(host.harness!.lane.readyFor(session.id)?.id).toBe(fresh.id)
      const rerun = await launch(channel, session.id, 'Try again')
      expect(rerun.id).not.toBe(run.id)
      await waitFor(() => pids().length === 2)
      await waitFor(async () => (await runsOf(channel, session.id))[0]?.state === 'working')
      expect(pids()[1]).not.toBe(pids()[0])

      // A close the host asks for is not an unexpected end: the run is stopped, not disconnected.
      await host.harness!.lane.close({
        acpConnectionId: fresh.id,
        expectedGeneration: fresh.generation,
      })
      await new Promise((resolve) => setTimeout(resolve, 300))
      const [closedByOwner] = (await connectionsOf(channel, session.id)).filter(
        (entry) => entry.id === fresh.id
      )
      expect(closedByOwner).toMatchObject({ state: 'closed', closeReason: 'closed by owner' })
      expect(
        host
          .harness!.events.read(session.id)
          .filter((event) => event.kind === 'run.disconnected' && event.harnessRunId === rerun.id)
      ).toEqual([])
    } finally {
      for (const pid of pids()) {
        try {
          process.kill(pid, 'SIGKILL')
        } catch {
          // Already gone.
        }
      }
      host.dispose()
      rmSync(dataDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('Start again after a kill: the new run waits for input, a follow-up is answered, and both runs stay in the log', async () => {
    const { dataDir, root, driver, pids } = folders()
    const { host, channel } = await boot(dataDir, driver, root)
    try {
      const session = await createSession(host, channel)
      await connect(channel, session.id)
      const run = await launch(channel, session.id, 'Refactor the parser')
      await waitFor(() => pids().length === 1)
      await waitFor(async () => (await runsOf(channel, session.id))[0]?.state === 'working')
      process.kill(pids()[0]!, 'SIGKILL')
      await waitFor(
        async () =>
          (await runsOf(channel, session.id)).find((entry) => entry.id === run.id)?.state ===
          'disconnected'
      )
      const endedGeneration = (await currentSession(channel, session.id)).generation

      // Start again: the chat relaunches the same harness with no prompt. A new harness starts,
      // and once its handshake is done the run waits for the first message instead of "starting".
      const restarted = await launch(channel, session.id)
      expect(restarted.id).not.toBe(run.id)
      const waiting = (await runsOf(channel, session.id)).find((entry) => entry.id === restarted.id)
      expect(waiting?.state).toBe('awaiting_input')
      const fresh = host.harness!.lane.readyFor(session.id)
      expect(fresh?.state).toBe('ready')
      // Nothing was sent to the new harness: no prompt is pending.
      expect(pids()).toHaveLength(1)

      // A follow-up is handed over at once and answered, and the run waits again afterwards.
      const live = await currentSession(channel, session.id)
      expect(live.generation).toBeGreaterThan(endedGeneration)
      const followUp = (body: Record<string, unknown>) =>
        channel.execute(
          commandFor(
            'dev.session.followUps',
            SCOPE_A,
            { runtimeSessionId: live.id, expectedGeneration: live.generation, ...body },
            { resource: sessionResource(live), idempotencyKey: randomUUID() }
          )
        )
      const queue = okValue(await followUp({ action: 'read' })) as unknown as { version: number }
      const enqueued = okValue(
        await followUp({
          action: 'enqueue',
          expectedVersion: queue.version,
          messageId: 'msg-after-restart',
          text: 'Are you back? please answer',
        })
      ) as unknown as { version: number; delivery: string }
      expect(enqueued.delivery).toBe('ready')
      const delivered = okValue(
        await followUp({ action: 'deliver', expectedVersion: enqueued.version })
      ) as unknown as { items: unknown[]; lastDelivery?: { status: string } }
      expect(delivered.lastDelivery?.status).toBe('accepted')
      await waitFor(() => pids().length === 2)
      expect(pids()[1]).not.toBe(pids()[0])
      await waitFor(() =>
        host
          .harness!.events.read(session.id)
          .some(
            (event) =>
              event.harnessRunId === restarted.id &&
              JSON.stringify(event).includes('Back and ready')
          )
      )
      await waitFor(
        async () =>
          (await runsOf(channel, session.id)).find((entry) => entry.id === restarted.id)?.state ===
          'awaiting_input'
      )
      const transitions = readFileSync(
        join(dataDir, 'dev-runtime', 'harness', 'runs.jsonl'),
        'utf8'
      )
        .split('\n')
        .filter((line) => line.includes(restarted.id))
        .join('\n')
      expect(transitions).toContain('"to":"working"')

      // The session's log keeps both runs: the earlier run's turn and its end, then the new run.
      const events = host.harness!.events.read(session.id)
      const created = events.filter((event) => event.kind === 'run.created')
      expect(created.map((event) => event.harnessRunId)).toEqual([run.id, restarted.id])
      expect(
        events.some(
          (event) =>
            event.harnessRunId === run.id && JSON.stringify(event).includes('Working on it')
        )
      ).toBe(true)
      expect(
        events.some((event) => event.kind === 'run.disconnected' && event.harnessRunId === run.id)
      ).toBe(true)
      expect(
        events.some(
          (event) => event.harnessRunId === restarted.id && event.generation === live.generation
        )
      ).toBe(true)
      await host.harness!.lane.close({
        acpConnectionId: fresh!.id,
        expectedGeneration: fresh!.generation,
      })
    } finally {
      for (const pid of pids()) {
        try {
          process.kill(pid, 'SIGKILL')
        } catch {
          // Already gone.
        }
      }
      host.dispose()
      rmSync(dataDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('a restarted app ends the ACP runs an earlier process left active, and connects afresh', async () => {
    const { dataDir, root, driver, pids } = folders()
    // The first app process: a driver whose harness the test never ends, as an app quit leaves it.
    const lingering: AcpLaneDriver = {
      driverId: 'acp-stdio',
      driverVersion: '1',
      async spawn() {
        return {
          ok: true,
          handshake: {
            protocolVersion: '1',
            capabilities: ['session'],
            sessionOperations: ['session.new', 'session.prompt'],
            history: 'unavailable',
            processIdentity: 'pid:earlier-app',
          },
        }
      },
      async close() {},
      async deliverPrompt(input) {
        return { ok: true, bytes: input.prompt.length, processIdentity: 'pid:earlier-app' }
      },
      subscribeUpdates: () => ({ close() {} }),
    }
    const first = await boot(dataDir, lingering, root)
    const session = await createSession(first.host, first.channel)
    const stale = await connect(first.channel, session.id)
    const run = await launch(first.channel, session.id)
    expect(RUN_ACTIVE).toContain(run.state)
    first.host.dispose()

    const second = await boot(dataDir, driver, root)
    try {
      const [retired] = (await connectionsOf(second.channel, session.id)).filter(
        (entry) => entry.id === stale.id
      )
      expect(retired).toMatchObject({
        state: 'closed',
        closeReason: ACP_HARNESS_NOT_RUNNING_AT_START,
      })
      const ended = (await runsOf(second.channel, session.id)).find((entry) => entry.id === run.id)
      expect(ended?.state).toBe('disconnected')
      const events = second.host.harness!.events.read(session.id)
      expect(
        events.find((event) => event.kind === 'run.disconnected' && event.harnessRunId === run.id)
          ?.payload
      ).toMatchObject({
        transport: 'acp',
        acpConnectionId: stale.id,
        detail: ACP_HARNESS_NOT_RUNNING_AT_START,
      })
      expect(
        events.some(
          (event) => event.kind === 'session.disconnected' && event.harnessRunId === run.id
        )
      ).toBe(true)

      // Nothing is left that claims to deliver: the session connects afresh and runs again.
      expect(second.host.harness!.lane.readyFor(session.id)).toBeUndefined()
      const fresh = await connect(second.channel, session.id)
      expect(fresh.state).toBe('ready')
      const rerun = await launch(second.channel, session.id, 'Pick up where we left off')
      await waitFor(() => pids().length === 1)
      expect(
        (await runsOf(second.channel, session.id)).find((r) => r.id === rerun.id)?.state
      ).not.toBe('disconnected')
      await second.host.harness!.lane.close({
        acpConnectionId: fresh.id,
        expectedGeneration: fresh.generation,
      })
    } finally {
      for (const pid of pids()) {
        try {
          process.kill(pid, 'SIGKILL')
        } catch {
          // Already gone.
        }
      }
      second.host.dispose()
      rmSync(dataDir, { recursive: true, force: true })
    }
  }, 60_000)
})

describe('an archived session', () => {
  test('ends its structured harness process and cancels its run', async () => {
    const { dataDir, root, driver, pids } = folders()
    const { host, channel } = await boot(dataDir, driver, root)
    try {
      const session = await createSession(host, channel)
      const connection = await connect(channel, session.id)
      expect(connection.state).toBe('ready')
      const run = await launch(channel, session.id, 'Refactor the parser')
      await waitFor(() => pids().length === 1)
      await waitFor(async () => (await runsOf(channel, session.id))[0]?.state === 'working')
      const pid = pids()[0]!

      const current = await currentSession(channel, session.id)
      okValue(
        await channel.execute(
          commandFor(
            'dev.session.archive',
            SCOPE_A,
            { runtimeSessionId: current.id, expectedGeneration: current.generation },
            { resource: sessionResource(current) }
          )
        )
      )

      // The harness process is gone, not left idle until the app quits.
      await waitFor(() => {
        try {
          process.kill(pid, 0)
          return false
        } catch {
          return true
        }
      })
      const ended = (await runsOf(channel, session.id)).find((entry) => entry.id === run.id)!
      expect(ended.state).toBe('cancelled')
      const [closed] = (await connectionsOf(channel, session.id)).filter(
        (entry) => entry.id === connection.id
      )
      expect(closed?.state).toBe('closed')
      const kinds = host.harness!.events.read(session.id).map((event) => event.kind)
      expect(kinds).toContain('run.cancelled')
      expect(kinds).not.toContain('run.disconnected')
    } finally {
      for (const pid of pids()) {
        try {
          process.kill(pid, 'SIGKILL')
        } catch {
          // Already gone.
        }
      }
      host.dispose()
      rmSync(dataDir, { recursive: true, force: true })
    }
  }, 30_000)
})

describe('the stdio ACP driver', () => {
  test('a harness whose output closes while it keeps running is stopped and reported ended; an owner close is not', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-acp-stdout-'))
    const script = join(dataDir, 'harness.sh')
    const pidFile = join(dataDir, 'harness.pid')
    // Answers the handshake, then on a prompt closes its stdout and keeps running, deaf to SIGTERM.
    writeFileSync(
      script,
      [
        `echo $$ >> '${pidFile}'`,
        'read line; printf \'{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\\n\'',
        'read line; printf \'{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s1"}}\\n\'',
        'read line',
        'exec 1>&-',
        "trap '' TERM",
        'while :; do sleep 0.05; done',
        '',
      ].join('\n')
    )
    const driver = createStdioAcpDriver({
      launchFor: () => ({ argv: ['/bin/sh', script], env: { PATH: process.env['PATH'] } }),
    })
    const installation = {
      id: INSTALLATION_ID,
      family: 'opencode',
      executableIdentity: script,
      executableLabel: 'stand-in harness',
      acpAvailability: 'available' as const,
      auth: 'ready' as const,
      health: 'healthy' as const,
      capabilities: [],
    }
    const exits: string[] = []
    try {
      const spawned = await driver.spawn({
        connectionId: 'c1',
        runtimeSessionId: 'r1',
        installation,
        cwd: dataDir,
        onExit: (detail) => exits.push(detail),
      })
      expect(spawned.ok).toBe(true)
      const updates: unknown[] = []
      driver.subscribeUpdates!({
        connectionId: 'c1',
        processIdentity: '',
        harnessRunId: 'h1',
        onUpdate: (update) => updates.push(update),
      })
      await driver.deliverPrompt!({
        connectionId: 'c1',
        processIdentity: '',
        harnessRunId: 'h1',
        prompt: 'hello',
      })
      await waitFor(() => exits.length === 1)
      expect(exits[0]).toStartWith('the harness process ended')
      // The open turn was answered before the end was reported.
      expect(updates).toContainEqual(
        expect.objectContaining({ sessionUpdate: 'prompt_response', stopReason: 'error' })
      )
      const [pid] = readFileSync(pidFile, 'utf8').trim().split('\n').map(Number)
      await waitFor(() => {
        try {
          process.kill(pid!, 0)
          return false
        } catch {
          return true
        }
      })
      // A later prompt to it is refused, not written to a closed pipe.
      expect(
        await driver.deliverPrompt!({
          connectionId: 'c1',
          processIdentity: '',
          harnessRunId: 'h1',
          prompt: 'again',
        })
      ).toMatchObject({ ok: false, code: 'invalid_state' })

      // A close the owner asks for is never reported as the harness ending.
      const second = await driver.spawn({
        connectionId: 'c2',
        runtimeSessionId: 'r1',
        installation,
        cwd: dataDir,
        onExit: (detail) => exits.push(detail),
      })
      expect(second.ok).toBe(true)
      await driver.close({ connectionId: 'c2', processIdentity: '' })
      await new Promise((resolve) => setTimeout(resolve, 400))
      expect(exits).toHaveLength(1)
    } finally {
      if (existsSync(pidFile))
        for (const pid of readFileSync(pidFile, 'utf8').trim().split('\n').map(Number)) {
          try {
            process.kill(pid, 'SIGKILL')
          } catch {
            // Already gone.
          }
        }
      rmSync(dataDir, { recursive: true, force: true })
    }
  }, 30_000)
})

const RUN_ACTIVE = ['resolving', 'starting', 'working', 'awaiting_input', 'awaiting_approval']
