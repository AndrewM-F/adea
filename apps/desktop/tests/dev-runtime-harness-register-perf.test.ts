// Harness register read paths over a large retained fixture (#31/#32/#400):
// the list/history/status paths project bounded records without re-reading the
// inventory or re-scanning the whole run set per item, while preserving order,
// cursors, projections, redaction, scope and generation fences.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  devOperationDefinitions,
  type DevCommand,
  type DevOperation,
  type HarnessRun,
  type RuntimeEventHistoryPage,
  type RuntimeSession,
  type Scope,
} from '../../../packages/types/src/dev-runtime'
import {
  registerHarnessRuntime,
  type HarnessRuntimeRegistration,
  type HarnessRuntimeInput,
} from '../shell/src/dev-runtime/harness/register'

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const FOREIGN_SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000099',
  workspaceId: '00000000-0000-4000-8000-000000000098',
  runtimeNodeId: '00000000-0000-4000-8000-000000000097',
}
const NOW = (): string => new Date().toISOString()

type OperationCounts = {
  jsonParse: number
  structuredClone: number
  filterCalls: number
  filterElements: number
  toSortedCalls: number
  toSortedElements: number
}

async function measured<T>(
  run: () => T | Promise<T>
): Promise<{ value: T; counts: OperationCounts }> {
  const counts: OperationCounts = {
    jsonParse: 0,
    structuredClone: 0,
    filterCalls: 0,
    filterElements: 0,
    toSortedCalls: 0,
    toSortedElements: 0,
  }
  const originalParse = JSON.parse
  const originalClone = globalThis.structuredClone
  const originalFilter = Array.prototype.filter
  const originalToSorted = Array.prototype.toSorted
  Reflect.set(
    JSON,
    'parse',
    function (text: string, reviver?: (key: string, value: unknown) => unknown): unknown {
      counts.jsonParse += 1
      return Reflect.apply(originalParse, JSON, reviver === undefined ? [text] : [text, reviver])
    }
  )
  Reflect.set(globalThis, 'structuredClone', function <
    Value,
  >(value: Value, options?: StructuredSerializeOptions): Value {
    counts.structuredClone += 1
    return originalClone(value, options)
  })
  Reflect.set(Array.prototype, 'filter', function (this: unknown[], ...args: unknown[]): unknown[] {
    counts.filterCalls += 1
    counts.filterElements += this.length
    return Reflect.apply(originalFilter, this, args) as unknown[]
  })
  Reflect.set(
    Array.prototype,
    'toSorted',
    function (this: unknown[], ...args: unknown[]): unknown[] {
      counts.toSortedCalls += 1
      counts.toSortedElements += this.length
      return Reflect.apply(originalToSorted, this, args) as unknown[]
    }
  )
  try {
    const value = await run()
    return { value, counts }
  } finally {
    Reflect.set(JSON, 'parse', originalParse)
    Reflect.set(globalThis, 'structuredClone', originalClone)
    Reflect.set(Array.prototype, 'filter', originalFilter)
    Reflect.set(Array.prototype, 'toSorted', originalToSorted)
  }
}

type Fixture = {
  dataDir: string
  sessions: Map<string, RuntimeSession>
  providers: Map<DevOperation, (command: DevCommand) => unknown>
  registration: HarnessRuntimeRegistration
  sessionIds: string[]
  installationIds: string[]
  runIds: string[]
  targetSessionId: string
  inventoryFile: string
}

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function connectionRecord(id: string, family: string, index: number) {
  return {
    kind: 'connection' as const,
    entry: {
      id,
      scope: SCOPE,
      family,
      displayName: family,
      driverId: 'fixture',
      driverVersion: '1',
      provenance: 'user_managed' as const,
      executableIdentity: `/fixture/harness/${family}/${index}`,
      executableLabel: family,
      protocol: 'acp' as const,
      acpAvailability: 'available' as const,
      acpVersion: '1',
      version: '1.2.3',
      auth: 'ready' as const,
      health: 'healthy' as const,
      compatibility: 'compatible' as const,
      capabilities: ['native', 'models', 'resume', 'cancel_confirmed'],
      sessionOperations: ['session.new', 'session.resume', 'session.prompt'],
      entitlementHints: [],
      limitations: [],
      transport: 'direct_local' as const,
      models: [
        { id: `${family}-model-a`, displayName: 'Model A', capabilities: ['tools'] },
        { id: `${family}-model-b`, displayName: 'Model B', capabilities: ['reasoning'] },
      ],
      observedAt: NOW(),
      generation: 1,
    },
  }
}

function runRecord(input: {
  index: number
  scope: Scope
  sessionId: string
  installationId: string
  state: HarnessRun['state']
  startedAt: string
}): HarnessRun {
  return {
    id: `10000000-0000-4000-8000-${String(input.index).padStart(12, '0')}`,
    scope: input.scope,
    runtimeSessionId: input.sessionId,
    installationId: input.installationId,
    agentProfile: {
      id: 'profile-fixture',
      version: 1,
      displayName: 'Fixture profile',
      capabilityPolicyVersion: 1,
    },
    ...(input.index < 60
      ? input.index === 4
        ? { nativeConversationId: '../invalid-conversation' }
        : input.index % 2 === 0
          ? { nativeConversationId: `conversation-${input.index}` }
          : {}
      : {}),
    state: input.state,
    generation: 1,
    startedAt: input.startedAt,
    version: 1 + (input.index % 5),
  }
}

function sessionRecord(id: string): RuntimeSession {
  return {
    id,
    scope: SCOPE,
    projectId: '00000000-0000-4000-8000-0000000000a1',
    repoId: '00000000-0000-4000-8000-0000000000a2',
    worktreeId: '00000000-0000-4000-8000-0000000000a3',
    lifecycle: 'ready',
    archived: false,
    projection: 'structured',
    generation: 1,
    version: 1,
  }
}

function eventRecord(input: {
  index: number
  sessionId: string
  generation: number
  seq: number
  kind: string
  classification: 'workspace_private' | 'workspace_metadata'
  payload: unknown
}) {
  return {
    schemaVersion: 1,
    eventId: `00000000-0000-4000-8000-${String(input.index).padStart(12, '0')}`,
    scope: SCOPE,
    runtimeSessionId: input.sessionId,
    generation: input.generation,
    seq: String(input.seq),
    occurredAt: new Date(Date.UTC(2026, 0, 1, 0, 0, input.seq % 60)).toISOString(),
    receivedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, input.seq % 60)).toISOString(),
    source: 'host',
    sourceEventId: `fixture-event-${input.index}`,
    confidence: 'authoritative',
    classification: input.classification,
    kind: input.kind,
    payload: input.payload,
  }
}

let commandCounter = 0
function commandFor(
  operation: DevOperation,
  body: Record<string, unknown>,
  resource?: DevCommand['resource'],
  scope: Scope = SCOPE
): DevCommand {
  commandCounter += 1
  return {
    schemaVersion: 1,
    operation,
    requestId: `40000000-0000-4000-8000-${String(commandCounter).padStart(12, '0')}`,
    nonce: `fixture-nonce-${commandCounter}-abcdef`,
    issuedAt: NOW(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    scope,
    capabilities: [...devOperationDefinitions[operation].capabilities],
    body,
    ...(resource === undefined ? {} : { resource }),
  } as DevCommand
}

async function buildFixture(): Promise<Fixture> {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-harness-register-perf-'))
  dirs.push(dataDir)
  mkdirSync(join(dataDir, 'dev-runtime', 'harness'), { recursive: true })
  mkdirSync(join(dataDir, 'dev-runtime', 'discovery'), { recursive: true })
  mkdirSync(join(dataDir, 'desktop-state'), { recursive: true })
  writeFileSync(join(dataDir, 'desktop-state', 'device.key'), Buffer.alloc(32, 9), { mode: 0o600 })

  const families = ['claude-code', 'codex', 'pi', 'opencode', 'gemini', 'auggie']
  const installationIds = Array.from(
    { length: 16 },
    (_, index) => `20000000-0000-4000-8000-${String(index).padStart(12, '0')}`
  )
  const inventoryFile = join(dataDir, 'dev-runtime', 'discovery', 'inventory.json')
  writeFileSync(
    inventoryFile,
    JSON.stringify({
      schemaVersion: 1,
      savedAt: NOW(),
      records: installationIds.map((id, index) =>
        connectionRecord(id, families[index % families.length]!, index)
      ),
    })
  )

  const sessionIds = Array.from(
    { length: 40 },
    (_, index) => `30000000-0000-4000-8000-${String(index).padStart(12, '0')}`
  )
  const sessions = new Map(sessionIds.map((id) => [id, sessionRecord(id)]))
  const targetSessionId = sessionIds[0]!

  const runs: HarnessRun[] = []
  for (let index = 0; index < 140; index += 1) {
    const state: HarnessRun['state'] =
      index < 30
        ? 'working'
        : index < 50
          ? 'awaiting_input'
          : index < 60
            ? 'awaiting_approval'
            : (['completed', 'failed', 'cancelled', 'disconnected'] as const)[index % 4]!
    runs.push(
      runRecord({
        index,
        scope: SCOPE,
        sessionId: sessionIds[index % sessionIds.length]!,
        installationId: installationIds[index % installationIds.length]!,
        state,
        startedAt: new Date(Date.UTC(2026, 0, 1) + (140 - index) * 60_000).toISOString(),
      })
    )
  }
  runs.push(
    runRecord({
      index: 900,
      scope: FOREIGN_SCOPE,
      sessionId: 'foreign-session',
      installationId: installationIds[0]!,
      state: 'working',
      startedAt: new Date(Date.UTC(2026, 0, 2)).toISOString(),
    })
  )
  writeFileSync(
    join(dataDir, 'dev-runtime', 'harness', 'runs.jsonl'),
    [
      JSON.stringify({ format: 'adea.harness-runs', version: 1 }),
      ...runs.map((run) => JSON.stringify({ put: run })),
    ].join('\n') + '\n'
  )

  const events = []
  let eventIndex = 0
  for (let seq = 1; seq <= 600; seq += 1) {
    eventIndex += 1
    const secret = seq === 594
    events.push(
      eventRecord({
        index: eventIndex,
        sessionId: targetSessionId,
        generation: 1,
        seq,
        kind: seq % 3 === 0 ? 'turn.user_input' : 'run.ready',
        classification: seq % 3 === 0 ? 'workspace_private' : 'workspace_metadata',
        payload:
          seq % 3 === 0
            ? {
                text: secret
                  ? 'Bearer supersecrettoken123 read /home/alice/private/file'
                  : `prompt ${seq}`,
                transport: 'acp',
              }
            : { harnessRunId: `run-${seq % 20}`, note: `fact ${seq}` },
      })
    )
  }
  for (let seq = 1; seq <= 100; seq += 1) {
    eventIndex += 1
    events.push(
      eventRecord({
        index: eventIndex,
        sessionId: sessionIds[1]!,
        generation: 1,
        seq,
        kind: 'run.ready',
        classification: 'workspace_metadata',
        payload: { note: `other ${seq}` },
      })
    )
  }
  writeFileSync(
    join(dataDir, 'dev-runtime', 'harness', 'session-events.jsonl'),
    [
      JSON.stringify({ format: 'adea.runtime-session-events', version: 1 }),
      ...events.map((event) => JSON.stringify({ add: event })),
    ].join('\n') + '\n'
  )

  const providers = new Map<DevOperation, (command: DevCommand) => unknown>()
  const authority = {
    registerCommandProvider(operation: DevOperation, handler: (command: DevCommand) => unknown) {
      providers.set(operation, handler)
    },
    registerStreamProvider() {},
    unregisterCommandProvider() {},
    unregisterStreamProvider() {},
    mintStreamGrant() {
      throw new Error('unused')
    },
    reauthorizeCommand() {
      return async () => undefined
    },
  } as unknown as HarnessRuntimeInput['authority']
  const registration = registerHarnessRuntime({
    authority,
    dataDir,
    scope: SCOPE,
    resolveSession: (id) => sessions.get(id),
    persistSession: (next) => {
      sessions.set(next.id, next)
    },
    resolveWorktreeRoot: () => dataDir,
    providerReachable: async () => true,
  })
  await registration.reconciled
  return {
    dataDir,
    sessions,
    providers,
    registration,
    sessionIds,
    installationIds,
    runIds: runs.filter((run) => run.scope === SCOPE).map((run) => run.id),
    targetSessionId,
    inventoryFile,
  }
}

async function call(
  fixture: Fixture,
  operation: DevOperation,
  body: Record<string, unknown> = {},
  resource?: DevCommand['resource'],
  scope: Scope = SCOPE
): Promise<unknown> {
  const provider = fixture.providers.get(operation)
  if (!provider) throw new Error(`provider missing: ${operation}`)
  return await provider(commandFor(operation, body, resource, scope))
}

function errorCode(run: () => unknown): string | undefined {
  try {
    run()
    return undefined
  } catch (error) {
    return (error as { code?: string }).code
  }
}

let fixture: Fixture

beforeAll(async () => {
  fixture = await buildFixture()
})

describe('harness register large-fixture read paths', () => {
  test('runs list projects reopens/pagination in one inventory read without per-item scans', async () => {
    // Warm the run journal and inventory before measuring the unchanged path.
    await call(fixture, 'dev.harness.runs', { limit: 60 })
    const listed = await measured(() => call(fixture, 'dev.harness.runs', { limit: 60 }))
    const page = listed.value as { items: HarnessRun[]; nextCursor?: string }
    expect(page.items).toHaveLength(60)
    expect(page.items.map((run) => run.id)).toEqual(fixture.runIds.slice(0, 60))
    expect(page.nextCursor).toBeDefined()
    // Active runs with a resumable installation and a valid conversation id project reopens.
    const reopenIndexes = page.items
      .map((run, index) => (run.reopensInTerminal ? index : -1))
      .filter((index) => index >= 0)
    expect(reopenIndexes).toEqual(
      page.items
        .map((_, index) => index)
        .filter((index) => index < 60 && index % 2 === 0 && index !== 4)
    )
    expect(page.items.filter((run) => run.scope.accountId !== SCOPE.accountId)).toEqual([])
    expect(listed.counts.jsonParse).toBeLessThanOrEqual(2)
    expect(listed.counts.structuredClone).toBeLessThanOrEqual(140)
    expect(listed.counts.toSortedCalls).toBe(0)
    expect(listed.counts.filterElements).toBeLessThanOrEqual(600)

    const first = (await call(fixture, 'dev.harness.runs', { limit: 25 })) as {
      items: HarnessRun[]
      nextCursor?: string
    }
    expect(first.items.map((run) => run.id)).toEqual(fixture.runIds.slice(0, 25))
    const second = (await call(fixture, 'dev.harness.runs', {
      limit: 25,
      cursor: first.nextCursor,
    })) as { items: HarnessRun[]; nextCursor?: string }
    expect(second.items.map((run) => run.id)).toEqual(fixture.runIds.slice(25, 50))
    expect(second.items.some((run) => first.items.some((older) => older.id === run.id))).toBe(false)

    const bySession = (await call(fixture, 'dev.harness.runs', {
      runtimeSessionId: fixture.targetSessionId,
      limit: 100,
    })) as { items: HarnessRun[] }
    expect(bySession.items.length).toBeGreaterThan(0)
    expect(bySession.items.every((run) => run.runtimeSessionId === fixture.targetSessionId)).toBe(
      true
    )
    const byInstallation = (await call(fixture, 'dev.harness.runs', {
      installationId: fixture.installationIds[0],
      limit: 100,
    })) as { items: HarnessRun[] }
    expect(
      byInstallation.items.every((run) => run.installationId === fixture.installationIds[0])
    ).toBe(true)

    const working = await measured(() =>
      call(fixture, 'dev.harness.runs', { state: 'working', limit: 60 })
    )
    expect((working.value as { items: HarnessRun[] }).items).toHaveLength(30)
    expect(working.counts.jsonParse).toBeLessThanOrEqual(2)
    expect(working.counts.toSortedCalls).toBe(0)

    const presented = fixture.registration.presentedRuns()
    expect(presented).toHaveLength(140)
    expect(presented.filter((run) => 'turn' in run && run.turn === 'finished')).toHaveLength(20)
  })

  test('history stays redacted and ordered and still refuses stale or foreign commands', async () => {
    const resource = {
      kind: 'runtime_session' as const,
      id: fixture.targetSessionId,
      generation: 1,
    }
    const historyBody = {
      runtimeSessionId: fixture.targetSessionId,
      expectedGeneration: 1,
      generation: 1,
      limit: 20,
    }
    await call(fixture, 'dev.session.history', historyBody, resource)
    const measuredHistory = await measured(() =>
      call(fixture, 'dev.session.history', historyBody, resource)
    )
    const page = measuredHistory.value as RuntimeEventHistoryPage
    expect(page.runtimeSessionId).toBe(fixture.targetSessionId)
    expect(page.items.length).toBeGreaterThan(0)
    const sequences = page.items.map((event) => BigInt(event.seq))
    for (let index = 1; index < sequences.length; index += 1)
      expect(sequences[index]).toBeGreaterThan(sequences[index - 1]!)
    const serialized = JSON.stringify(page.items)
    expect(serialized).not.toContain('supersecrettoken123')
    expect(serialized).not.toContain('/home/alice')
    expect(serialized).toContain('[secret redacted]')
    expect(serialized).toContain('~/private/file')
    expect(measuredHistory.counts.jsonParse).toBe(0)
    expect(measuredHistory.counts.structuredClone).toBe(0)

    expect(
      errorCode(() =>
        fixture.providers.get('dev.session.history')!(
          commandFor('dev.session.history', { ...historyBody, expectedGeneration: 2 }, resource)
        )
      )
    ).toBe('stale_generation')
    expect(() =>
      fixture.providers.get('dev.session.history')!(
        commandFor('dev.session.history', { ...historyBody, expectedGeneration: '1' }, resource)
      )
    ).toThrow('expected integer')
    expect(
      errorCode(() =>
        fixture.providers.get('dev.session.history')!(
          commandFor('dev.session.history', historyBody, resource, FOREIGN_SCOPE)
        )
      )
    ).toBe('channel_unauthorized')
    expect(
      errorCode(() =>
        fixture.providers.get('dev.session.history')!(
          commandFor('dev.session.history', historyBody, {
            kind: 'runtime_session',
            id: fixture.sessionIds[1]!,
            generation: 1,
          })
        )
      )
    ).toBe('identity_mismatch')

    const runStatusBody = {
      runtimeSessionId: fixture.targetSessionId,
      expectedGeneration: 1,
      harnessRunId: fixture.runIds[0]!,
      state: 'working',
      source: 'host',
    }
    const status = (await call(
      fixture,
      'dev.harness.runStatus',
      runStatusBody,
      resource
    )) as HarnessRun
    expect(status.id).toBe(fixture.runIds[0])
    expect(
      errorCode(() =>
        fixture.providers.get('dev.harness.runStatus')!(
          commandFor('dev.harness.runStatus', { ...runStatusBody, expectedGeneration: 2 }, resource)
        )
      )
    ).toBe('stale_generation')
    expect(
      errorCode(() =>
        fixture.providers.get('dev.harness.runStatus')!(
          commandFor('dev.harness.runStatus', runStatusBody, resource, FOREIGN_SCOPE)
        )
      )
    ).toBe('channel_unauthorized')
  })

  test('inventory read and unchanged refresh keep parallel freshness and leave storage unchanged', async () => {
    const before = readFileSync(fixture.inventoryFile, 'utf8')
    const inventory = await measured(() => call(fixture, 'dev.harness.inventory', {}))
    const snapshot = inventory.value as {
      scope: Scope
      items: Array<Record<string, unknown>>
      freshness: string[]
    }
    expect(snapshot.scope).toEqual(SCOPE)
    expect(snapshot.items).toHaveLength(16)
    expect(snapshot.freshness).toHaveLength(16)
    expect(snapshot.items.every((item) => !Object.hasOwn(item, 'freshness'))).toBe(true)
    expect(snapshot.items.every((item) => item.scope !== undefined)).toBe(true)
    expect(inventory.counts.jsonParse).toBeLessThanOrEqual(1)
    expect(inventory.counts.structuredClone).toBe(0)

    const refresh = await measured(() =>
      call(fixture, 'dev.harness.inventoryRefresh', { probe: 'none' })
    )
    const refreshed = refresh.value as typeof snapshot
    expect(refreshed.scope).toEqual(snapshot.scope)
    expect(refreshed.items).toEqual(snapshot.items)
    expect(refreshed.freshness).toEqual(snapshot.freshness)
    expect(refresh.counts.jsonParse).toBeLessThanOrEqual(1)
    expect(refresh.counts.structuredClone).toBe(0)
    expect(readFileSync(fixture.inventoryFile, 'utf8')).toBe(before)
  })
})
