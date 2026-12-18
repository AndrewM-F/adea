// A Compare candidate's model, end to end (adea#402): the omarchy device re-run (Dec 18, main at
// 7757fe9c) chose "Haiku (haiku)" for a Claude Code candidate and the app started
// `claude -p --input-format stream-json … --session-id …` with no --model, and the row read
// "Harness default". This drives the real path a candidate takes: planComparison and
// launchComparison, the real Chat conversation model (dev.session.create, then
// dev.session.launchHarness with the launch body it builds), the host's harness register on the
// structured lane, and Claude's stream-json driver, whose exact argv is checked.
import { afterEach, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type {
  DevCommand,
  DevOperation,
  RuntimeSession,
  Scope,
} from '../../../packages/types/src/dev-runtime'
import {
  launchComparison,
  planComparison,
} from '../../../packages/dev-view/src/chat/model/comparison'
import { createChatConversationModel } from '../../../packages/dev-view/src/chat/model/index'
import { createSessionLineageStore } from '../../../packages/dev-view/src/chat/model/session-lineage'
import { createChannelAuthority } from '../shell/src/dev-runtime/channel/authority'
import {
  claudeStreamArgv,
  createClaudeStreamDriver,
  createFamilyDriver,
} from '../shell/src/dev-runtime/harness/claude-stream-driver'
import { createStdioAcpDriver } from '../shell/src/dev-runtime/harness/acp-stdio-driver'
import { registerHarnessRuntime } from '../shell/src/dev-runtime/harness/register'

const dirs: string[] = []
const closers: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of closers.splice(0)) await close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function host() {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-compare-model-'))
  dirs.push(dataDir)
  const scope: Scope = {
    accountId: randomUUID(),
    workspaceId: randomUUID(),
    runtimeNodeId: randomUUID(),
  }
  const projectId = randomUUID()
  const repoId = randomUUID()
  const claudeId = randomUUID()
  const inventoryDir = join(dataDir, 'dev-runtime', 'discovery')
  mkdirSync(inventoryDir, { recursive: true })
  writeFileSync(
    join(inventoryDir, 'inventory.json'),
    JSON.stringify({
      schemaVersion: 1,
      savedAt: new Date().toISOString(),
      records: [
        {
          kind: 'connection',
          entry: {
            id: claudeId,
            scope,
            family: 'claude-code',
            displayName: 'Claude Code',
            driverId: 'fixture',
            driverVersion: '1',
            provenance: 'user_managed',
            executableIdentity: '/usr/lib/claude-code/claude',
            executableLabel: 'claude',
            protocol: 'native',
            acpAvailability: 'available',
            acpVersion: '1',
            version: '2.1.346',
            auth: 'ready',
            health: 'healthy',
            compatibility: 'compatible',
            capabilities: ['native', 'models', 'resume'],
            sessionOperations: ['session.new', 'session.resume'],
            entitlementHints: [],
            limitations: [],
            transport: 'direct_local',
            models: [],
            observedAt: new Date().toISOString(),
            generation: 1,
          },
        },
      ],
    })
  )
  const sessions = new Map<string, RuntimeSession>()
  const argv: string[][] = []
  const lines: string[] = []
  const driver = createClaudeStreamDriver({
    // The real argv is recorded; a stand-in that waits on stdin runs in its place.
    argvFor: (executable, launch) => {
      argv.push(claudeStreamArgv(executable, launch))
      return ['bash', '-c', 'read -r line']
    },
    environment: () => ({ PATH: process.env.PATH }),
    log: (line) => lines.push(line),
  })
  const providers = new Map<DevOperation, (command: DevCommand) => unknown>()
  registerHarnessRuntime({
    authority: {
      ...createChannelAuthority({ shellHost: '127.0.0.1', shellOrigin: 'http://127.0.0.1:4789' }),
      registerCommandProvider: (operation, handler) => {
        providers.set(operation, handler)
      },
    },
    scope,
    dataDir,
    log: (line) => lines.push(line),
    resolveSession: (id) => sessions.get(id),
    persistSession: (next) => {
      sessions.set(next.id, next)
    },
    resolveWorktreeRoot: () => dataDir,
    isolateNativeConfig: async () => ({ ok: true, args: [], env: {} }),
    acpDriver: createFamilyDriver({ 'claude-code': driver }, createStdioAcpDriver()),
  })
  // The runtime the client talks to: the session registry faked, every harness operation real.
  const runtime = {
    execute: async (command: DevCommand) => {
      try {
        const body = command.body as Record<string, unknown>
        switch (command.operation) {
          case 'dev.project.list':
            return { ok: true, value: { items: [{ id: projectId, scope }] } }
          case 'dev.worktree.create':
            return { ok: true, value: { worktree: { id: randomUUID() } } }
          case 'dev.session.create': {
            const session: RuntimeSession = {
              id: randomUUID(),
              scope,
              projectId,
              repoId,
              worktreeId: body.worktreeId as string,
              lifecycle: 'ready',
              archived: false,
              projection: 'structured',
              generation: 1,
              version: 1,
            }
            sessions.set(session.id, session)
            return { ok: true, value: session }
          }
          case 'dev.session.get':
            return { ok: true, value: sessions.get(body.runtimeSessionId as string) }
          default: {
            const provider = providers.get(command.operation)
            if (!provider) throw new Error(`unexpected ${command.operation}`)
            return { ok: true, value: await provider(command) }
          }
        }
      } catch (error) {
        return { ok: false, error }
      }
    },
  }
  closers.push(async () => {
    for (const session of sessions.values()) {
      const runs = (await providers.get('dev.harness.runs')?.({
        scope,
        body: { runtimeSessionId: session.id },
      } as DevCommand)) as { items?: Array<{ id: string }> } | undefined
      for (const run of runs?.items ?? [])
        await runtime.execute({
          operation: 'dev.session.cancelHarness',
          scope,
          resource: { kind: 'runtime_session', id: session.id, generation: session.generation },
          body: {
            runtimeSessionId: session.id,
            expectedGeneration: sessions.get(session.id)!.generation,
            harnessRunId: run.id,
          },
        } as unknown as DevCommand)
    }
  })
  return { scope, projectId, repoId, claudeId, runtime, argv, lines, sessions, providers }
}

test('a Compare candidate on Claude Code starts its stream-json process with the chosen model', async () => {
  const rig = host()
  const model = createChatConversationModel(rig.runtime as never, rig.scope)
  const storage = new Map<string, string>()
  const journal = createSessionLineageStore({
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => void storage.set(key, value),
  })
  const choices = {
    agentProfile: { id: 'device-lead', version: 1 },
    harnesses: [
      {
        installationId: rig.claudeId,
        family: 'claude-code',
        name: 'Claude Code',
        acp: true,
        models: [
          { id: 'sonnet', displayName: 'Sonnet' },
          { id: 'haiku', displayName: 'Haiku' },
        ],
      },
    ],
  }
  const source = {
    runtimeSessionId: randomUUID(),
    scope: rig.scope,
    projectId: rig.projectId,
    repoId: rig.repoId,
    worktreeId: randomUUID(),
    archived: false,
    generation: 1,
  }
  const plan = planComparison(
    {
      source: source as never,
      brief: 'Write answer.txt',
      candidates: [
        { installationId: rig.claudeId, modelId: 'haiku' },
        { installationId: rig.claudeId },
      ],
      baseSha: 'feedface0123456789',
    },
    choices
  )
  if (!plan.ok) throw new Error(plan.problems.join('; '))
  const record = await launchComparison(
    { model, runtime: rig.runtime as never, journal, choices },
    source as never,
    plan,
    'cmp-model'
  )
  expect(record.candidates.map((candidate) => candidate.state)).toEqual(['launched', 'launched'])
  expect(record.candidates[0]!.agent).toMatchObject({ modelId: 'haiku', modelName: 'Haiku' })
  // The exact argv of each candidate's Claude, as the device listed it, with the model in place.
  expect(rig.argv).toHaveLength(2)
  const [haiku, harnessDefault] = rig.argv
  expect(haiku!.slice(0, -2)).toEqual([
    '/usr/lib/claude-code/claude',
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--permission-mode',
    'default',
    '--permission-prompt-tool',
    'stdio',
    '--setting-sources',
    '',
    '--strict-mcp-config',
    '--model',
    'haiku',
  ])
  expect(haiku!.at(-2)).toBe('--session-id')
  expect(harnessDefault).not.toContain('--model')
  // The run the row reads names the model too.
  const runs = await model.runs(record.candidates[0]!.runtimeSessionId!)
  expect(runs.at(-1)?.modelId).toBe('haiku')
  // And the app log says which lane started it and with which model.
  expect(
    rig.lines.some((line) =>
      /dev harness: launch .*family=claude-code lane=structured model=haiku/.test(line)
    )
  ).toBe(true)
  expect(
    rig.lines.some(
      (line) => line.includes('claude stream-json start') && line.includes('--model haiku')
    )
  ).toBe(true)
  expect(rig.lines.some((line) => /lane=structured model=\(harness default\)/.test(line))).toBe(
    true
  )
})
