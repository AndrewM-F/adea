// A structured harness asking permission for a tool, answered by the person, on the real host.
//
// A Dev session runs a stand-in ACP harness through the stdio driver. Each prompt makes it ask
// `session/request_permission` for `npm test` and write down the answer it got. The host holds the
// request open, records `approval.requested` (answerable through
// `dev.session.answerHarnessApproval`), shows it on the run (`pendingApprovals`, state
// `awaiting_approval`), and answers the harness only with the person's decision. Stopping the run
// expires what is still waiting. A stand-in Claude asks its own question (`AskUserQuestion`) too:
// here is how a run it holds is told of (harness-questions.test.ts answers one).
import { describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type {
  DevCommand,
  DevReply,
  HarnessRun,
  Scope,
} from '../../../packages/types/src/dev-runtime'
import { createOwnerApprovalVerifier } from '../shell/src/dev-runtime/authority'
import { createInMemoryVaultKeyStore } from '../shell/src/dev-runtime/vault'
import { createChannelAuthority } from '../shell/src/dev-runtime/channel/authority'
import {
  createDesktopIdentityAuthority,
  type DesktopIdentityVerifier,
} from '../shell/src/dev-runtime/channel/identity'
import { createChannelGateway } from '../shell/src/dev-runtime/channel/server'
import { createDevRuntimeHost } from '../shell/src/dev-runtime'
import { createHarnessRunNotificationPublisher } from '../shell/src/notifications/harness-run-notifications'
import { createStdioAcpDriver } from '../shell/src/dev-runtime/harness/acp-stdio-driver'
import { createClaudeStreamDriver } from '../shell/src/dev-runtime/harness/claude-stream-driver'
import type { WorktreeService } from '../shell/src/dev-runtime/worktrees/service'
import { channelExecutor, commandFor, errorOf, okValue } from './fixtures/dev-runtime-commands'

const SHELL_HOST = '127.0.0.1'
const SHELL_ORIGIN = `http://${SHELL_HOST}:4831`
const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const SESSION = {
  credential: 'c'.repeat(43),
  sessionId: 'sess-approval-0000-0001',
  expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
}
const WORKTREE_ID = '00000000-0000-4000-8000-0000000000bb'
const PROJECT_ID = '00000000-0000-4000-8000-0000000000aa'
const REPO_ID = '00000000-0000-4000-8000-0000000000ab'
const INSTALLATION_ID = '00000000-0000-4000-8000-0000000000c1'

/** Asks permission to run `npm test` on every prompt and logs the outcome it was given. */
function harnessScript(log: string): string {
  return `
const { appendFileSync } = require('node:fs')
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
let nextId = 500
const waiting = new Map()
let buffer = ''
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let i
  while ((i = buffer.indexOf('\\n')) >= 0) {
    const m = JSON.parse(buffer.slice(0, i)); buffer = buffer.slice(i + 1)
    if (typeof m.method !== 'string') {
      const resolve = waiting.get(m.id)
      if (resolve) { waiting.delete(m.id); resolve(m) }
      continue
    }
    if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1 } })
    else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: 's1' } })
    else if (m.method === 'session/prompt') {
      const id = nextId++
      waiting.set(id, (reply) => {
        appendFileSync(${JSON.stringify(log)}, JSON.stringify(reply.result.outcome) + '\\n')
        send({ id: m.id, result: { stopReason: 'end_turn' } })
      })
      send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'tool_call', toolCallId: 't' + id, title: 'npm test', kind: 'execute', status: 'pending' } } })
      send({ id, method: 'session/request_permission', params: {
        sessionId: 's1',
        toolCall: { toolCallId: 't' + id, title: 'npm test', kind: 'execute', rawInput: { command: 'npm test' } },
        options: [
          { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
          { optionId: 'always', name: 'Always', kind: 'allow_always' },
          { optionId: 'no', name: 'Reject', kind: 'reject_once' },
        ],
      } })
    }
  }
})
setInterval(() => {}, 1000)
`
}

/**
 * Asks its own question on every message, and with `also` for a tool beside it, and logs the tool
 * result's answers it was given.
 */
function claudeScript(log: string, also: boolean): string {
  return `
const { appendFileSync } = require('node:fs')
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let n = 0
let buffer = ''
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let i
  while ((i = buffer.indexOf('\\n')) >= 0) {
    const m = JSON.parse(buffer.slice(0, i)); buffer = buffer.slice(i + 1)
    if (m.type === 'user') {
      send({ type: 'control_request', request_id: 'ask-' + ++n, request: {
        subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: 'tu' + n,
        input: { questions: [{ question: 'Which database?', header: 'DB', multiSelect: false,
          options: [{ label: 'Postgres' }, { label: 'SQLite' }] }] },
      } })
      if (${also}) send({ type: 'control_request', request_id: 'use-' + n, request: {
        subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'tb' + n, input: { command: 'npm test' },
      } })
    }
    else if (m.type === 'control_response') {
      const { behavior, updatedInput } = m.response.response
      appendFileSync(${JSON.stringify(log)}, JSON.stringify({ behavior, answers: updatedInput?.answers ?? null }) + '\\n')
      send({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' })
    }
  }
})
setInterval(() => {}, 1000)
`
}

function seedAcpInstallation(dataDir: string, executable: string, family: string): void {
  const entry = {
    id: INSTALLATION_ID,
    scope: SCOPE,
    family,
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

async function boot(asks: 'permission' | 'question' | 'both' = 'permission') {
  const claude = asks !== 'permission'
  const told: string[] = []
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-harness-approval-'))
  const root = join(dataDir, 'worktree')
  mkdirSync(root, { recursive: true })
  const script = join(dataDir, 'opencode-acp.js')
  const log = join(dataDir, 'outcomes.jsonl')
  writeFileSync(script, claude ? claudeScript(log, asks === 'both') : harnessScript(log))
  seedAcpInstallation(dataDir, script, claude ? 'claude-code' : 'opencode')
  const stateDir = join(dataDir, 'desktop-state')
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  writeFileSync(join(stateDir, 'device.key'), randomBytes(32), { mode: 0o600 })
  const verifier: DesktopIdentityVerifier = {
    async verifySession() {
      return [SCOPE.workspaceId]
    },
    async verifyNodeEligibility() {
      return
    },
  }
  const identity = createDesktopIdentityAuthority({
    dataDir,
    verifier,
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
  await identity.bind({ session: SESSION, claimed: SCOPE })
  let runs: (() => readonly HarnessRun[]) | undefined
  const notifications = createHarnessRunNotificationPublisher({
    readRuns: () => runs?.() ?? [],
    focusedSessionId: () => undefined,
    windowFocused: () => false,
    enabledKinds: () => new Set(['awaiting_approval']),
    request: ({ kind }) => told.push(kind),
  })
  const host = createDevRuntimeHost({
    publish: (event, payload) => notifications.onPublishedEvent(event, payload),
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
    worktreeService: {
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
    } as unknown as WorktreeService,
    acpDriver: claude
      ? createClaudeStreamDriver({ argvFor: () => [process.execPath, script] })
      : createStdioAcpDriver({
          launchFor: () => ({
            argv: [process.execPath, script],
            env: { PATH: process.env['PATH'] },
          }),
        }),
  })
  runs = () => host.harness!.presentedRuns()
  notifications.seed()
  mkdirSync(join(dataDir, 'dev-runtime', 'runtime'), { recursive: true })
  const execute: (command: DevCommand) => Promise<DevReply> = channelExecutor(authority)
  const outcomes = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>)
      : []
  return { dataDir, host, execute, outcomes, told }
}

type Booted = Awaited<ReturnType<typeof boot>>

/** Stops every harness this host still runs, then lets go of the host and its folder. */
async function teardown({ host, dataDir }: Booted) {
  for (const connection of host.harness!.lane.list({ state: 'ready' }))
    await host
      .harness!.lane.close({
        acpConnectionId: connection.id,
        expectedGeneration: connection.generation,
      })
      .catch(() => undefined)
  host.dispose()
  rmSync(dataDir, { recursive: true, force: true })
}

const resource = (session: { id: string; generation: number }) => ({
  kind: 'runtime_session',
  id: session.id,
  generation: session.generation,
})

async function current(execute: Booted['execute'], id: string) {
  const page = okValue(await execute(commandFor('dev.session.list', SCOPE, {}))) as unknown as {
    items: Array<{ id: string; generation: number }>
  }
  return page.items.find((entry) => entry.id === id)!
}

async function runsOf(execute: Booted['execute'], sessionId: string): Promise<HarnessRun[]> {
  const page = okValue(
    await execute(commandFor('dev.harness.runs', SCOPE, { runtimeSessionId: sessionId }))
  ) as unknown as { items: HarnessRun[] }
  return page.items
}

async function waitFor(probe: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (!(await probe())) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** A session with a live harness asking for approval; resolves once the request is held. */
async function asking({ host, execute }: Booted) {
  host.projectSession?.upsertProject({
    id: PROJECT_ID,
    scope: SCOPE,
    repoIds: [REPO_ID],
    lifecycle: 'ready',
    version: 1,
  })
  const created = okValue(
    await execute(
      commandFor('dev.session.create', SCOPE, {
        projectId: PROJECT_ID,
        repoId: REPO_ID,
        worktreeId: WORKTREE_ID,
      })
    )
  ) as unknown as { id: string; generation: number }
  let session = await current(execute, created.id)
  okValue(
    await execute(
      commandFor(
        'dev.harness.acpConnect',
        SCOPE,
        {
          runtimeSessionId: session.id,
          expectedGeneration: session.generation,
          harnessInstallationId: INSTALLATION_ID,
        },
        { resource: resource(session) }
      )
    )
  )
  session = await current(execute, created.id)
  const run = okValue(
    await execute(
      commandFor(
        'dev.session.launchHarness',
        SCOPE,
        {
          runtimeSessionId: session.id,
          expectedGeneration: session.generation,
          harnessInstallationId: INSTALLATION_ID,
          agentProfileId: 'profile-1',
          agentProfileVersion: 1,
          initialPrompt: 'Run the tests',
        },
        { resource: resource(session) }
      )
    )
  ) as unknown as HarnessRun
  await waitFor(async () =>
    (await runsOf(execute, created.id)).some(
      (entry) => entry.pendingApprovals?.length || entry.pendingQuestion
    )
  )
  session = await current(execute, created.id)
  const listed = (await runsOf(execute, created.id)).find((entry) => entry.id === run.id)!
  const answer = (body: Record<string, unknown>) =>
    execute(
      commandFor(
        'dev.session.answerHarnessApproval',
        SCOPE,
        {
          runtimeSessionId: session.id,
          expectedGeneration: session.generation,
          harnessRunId: run.id,
          approvalRequestId: listed.pendingApprovals![0]!.requestId,
          effectDigest: listed.pendingApprovals![0]!.effectDigest,
          decision: 'approved',
          ...body,
        },
        { resource: resource(session) }
      )
    )
  const asked = host
    .harness!.events.read(session.id)
    .find((event) => event.kind === 'question.requested')
  const answerQuestion = () =>
    execute(
      commandFor(
        'dev.session.answerHarnessQuestion',
        SCOPE,
        {
          runtimeSessionId: session.id,
          expectedGeneration: session.generation,
          harnessRunId: run.id,
          questionRequestId: (asked!.payload as { requestId: string }).requestId,
          answers: [{ questionId: 'q0', optionIds: ['o1'] }],
        },
        { resource: resource(session) }
      )
    )
  return { session, run, listed, answer, answerQuestion }
}

describe('a harness asking permission, answered in ADEA', () => {
  test('held, shown on the run, approved once with the allow option, then refused a second time', async () => {
    const booted = await boot()
    const { host, execute, outcomes } = booted
    try {
      const { session, run, listed, answer } = await asking(booted)
      expect(listed.state).toBe('awaiting_approval')
      expect(listed.pendingApprovals).toEqual([
        expect.objectContaining({ prompt: 'Run npm test', generation: session.generation }),
      ])
      const requested = host
        .harness!.events.read(session.id)
        .find((event) => event.kind === 'approval.requested')!
      expect(requested.payload).toMatchObject({
        prompt: 'Run npm test',
        eligibility: { eligible: true, command: 'dev.harness.approval-answer' },
        effectDigest: listed.pendingApprovals![0]!.effectDigest,
      })
      // The harness has no answer while the person has not decided.
      expect(outcomes()).toEqual([])

      // A forged digest is refused and decides nothing.
      expect(errorOf(await answer({ effectDigest: `sha256:${'f'.repeat(64)}` }))).toMatchObject({
        code: 'identity_mismatch',
      })
      expect(outcomes()).toEqual([])

      okValue(await answer({}))
      await waitFor(() => outcomes().length === 1)
      expect(outcomes()).toEqual([{ outcome: 'selected', optionId: 'yes' }])
      const resolved = host
        .harness!.events.read(session.id)
        .find((event) => event.kind === 'approval.resolved')!
      expect(resolved.payload).toMatchObject({
        requestEventId: requested.eventId,
        decision: 'approved',
        actorId: SCOPE.accountId,
      })
      const after = (await runsOf(execute, session.id)).find((entry) => entry.id === run.id)!
      expect(after.pendingApprovals).toBeUndefined()
      expect(after.state).not.toBe('awaiting_approval')

      expect(errorOf(await answer({ decision: 'denied' }))).toMatchObject({
        code: 'already_completed',
      })
      expect(outcomes()).toHaveLength(1)
    } finally {
      await teardown(booted)
    }
  }, 60_000)

  test('denied: the harness gets its one-time reject', async () => {
    const booted = await boot()
    const { outcomes } = booted
    try {
      const { answer } = await asking(booted)
      okValue(await answer({ decision: 'denied' }))
      await waitFor(() => outcomes().length === 1)
      expect(outcomes()).toEqual([{ outcome: 'selected', optionId: 'no' }])
    } finally {
      await teardown(booted)
    }
  }, 60_000)

  test('stopping the run expires the request it holds', async () => {
    const booted = await boot()
    const { host, execute } = booted
    try {
      const { session, run, answer } = await asking(booted)
      okValue(
        await execute(
          commandFor(
            'dev.session.cancelHarness',
            SCOPE,
            {
              runtimeSessionId: session.id,
              expectedGeneration: session.generation,
              harnessRunId: run.id,
            },
            { resource: resource(session) }
          )
        )
      )
      const expired = host
        .harness!.events.read(session.id)
        .find((event) => event.kind === 'approval.expired')
      expect(expired).toMatchObject({ generation: session.generation, harnessRunId: run.id })
      const refused = errorOf(await answer({}))
      expect(['already_completed', 'stale_generation']).toContain(refused.code)
    } finally {
      await teardown(booted)
    }
  }, 60_000)
})

describe("a run held by Claude's own question", () => {
  test('is told of as waiting for a reply, while its turn stays held', async () => {
    const booted = await boot('question')
    try {
      const { run, listed } = await asking(booted)
      expect(listed.pendingQuestion).toMatchObject({ prompt: 'Which database?' })
      expect(listed.state).toBe('awaiting_approval')
      const presented = booted.host.harness!.presentedRuns()
      expect(presented.find((entry) => entry.id === run.id)!.state).toBe('awaiting_input')
    } finally {
      await teardown(booted)
    }
  }, 60_000)

  test('an approval asked beside an open question is told as one', async () => {
    const booted = await boot('both')
    const { execute, told } = booted
    try {
      const { session, answerQuestion } = await asking(booted)
      await waitFor(async () =>
        (await runsOf(execute, session.id)).some((entry) => entry.pendingApprovals?.length)
      )
      expect(told).toEqual(['awaiting_approval'])
      // The question goes, and the approval it stood beside is not told again.
      okValue(await answerQuestion())
      expect(told).toEqual(['awaiting_approval'])
    } finally {
      await teardown(booted)
    }
  }, 60_000)
})
