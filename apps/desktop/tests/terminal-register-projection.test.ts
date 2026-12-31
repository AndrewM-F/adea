// Terminal records are projected for every listed terminal. The list must not walk Core's terminal
// mirror once per projected terminal (that made a filtered list quadratic in the number of
// terminals), and projects the same values as before: ordering, filters, agent status clipping,
// last output sequence and generation, plus the resize reply. A fake Core host: no binary, no PTY.
import { describe, expect, spyOn, test } from 'bun:test'

import type {
  DevCommand,
  DevStreamGrant,
  Scope,
  TerminalRecord,
} from '../../../packages/types/src/dev-runtime'
import { registerTerminalRuntime } from '../shell/src/dev-runtime/terminal/register'
import type { CoreHost, CoreTerminal } from '../shell/src/herdr-core'

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const OBSERVED_AT = '2023-11-14T22:13:20.000Z'
const TERMINAL_COUNT = 2000

const pad = (value: number) => String(value).padStart(12, '0')
const terminalIdOf = (index: number) => `00000000-0000-4000-8000-${pad(index)}`
const sessionIdOf = (index: number) => `10000000-0000-4000-8000-${pad(index)}`
const worktreeIdOf = (slot: number) => `20000000-0000-4000-8000-${pad(slot)}`
const processIdOf = (index: number) => `30000000-0000-4000-8000-${pad(index)}`
const profileIdOf = (index: number) => `50000000-0000-4000-8000-${pad(index)}`
const generationOf = (index: number) => 1 + (index % 3)

/** The terminal mirror, counting every record yielded to a scan. */
class CountingTerminalMap extends Map<string, CoreTerminal> {
  valuesScans = 0
  yields = 0
  override values(): IterableIterator<CoreTerminal> {
    this.valuesScans += 1
    return this.counted(super.values())
  }
  private *counted(inner: IterableIterator<CoreTerminal>) {
    for (const record of inner) {
      this.yields += 1
      yield record
    }
  }
  reset(): void {
    this.valuesScans = 0
    this.yields = 0
  }
}

function coreTerminal(index: number): CoreTerminal {
  const reported = index === 10 || index === 1234
  const status =
    index === 10
      ? { state: 'working', msg: `${'m'.repeat(250)}-10`, app: `${'a'.repeat(70)}-10` }
      : reported
        ? { state: 'blocked', kind: 'permission', msg: 'needs permission', app: 'claude' }
        : undefined
  return {
    address: `t${index + 1}`,
    argv: ['/bin/sh'],
    cols: 80,
    rows: 24,
    cwd: '/srv/project',
    created_ms: 1_000 + index,
    keep: true,
    labels: {
      'adea.account': scope.accountId,
      'adea.workspace': scope.workspaceId,
      'adea.node': scope.runtimeNodeId,
      'adea.session': sessionIdOf(index),
      'adea.worktree': worktreeIdOf(index % 25),
      'adea.process': processIdOf(index),
      'adea.generation': String(generationOf(index)),
      ...(index % 7 === 0 ? { 'adea.profile': profileIdOf(index) } : {}),
    },
    name: terminalIdOf(index).replaceAll('-', ''),
    pid: null,
    reported,
    ...(status ? { status } : {}),
    state: index % 11 === 0 ? 'finished' : 'live',
    title: '',
    turn: 0,
  }
}

type Attachment = {
  address: string
  handlers: {
    onData: (bytes: Uint8Array) => void
    onClose: (close: { reason: string }) => void
  }
}

function fixture(terminalCount = TERMINAL_COUNT) {
  const mirror = new CountingTerminalMap()
  for (let index = 0; index < terminalCount; index += 1) {
    const record = coreTerminal(index)
    mirror.set(record.address, record)
  }
  const attachments: Attachment[] = []
  const connection = {
    request: async () => ({ text: '' }),
    attach: async (params: { terminal: string }, handlers: Attachment['handlers']) => {
      attachments.push({ address: params.terminal, handlers })
      return {
        software: undefined,
        terminal: mirror.get(params.terminal)!,
        stream: {
          channel: 1,
          write: () => undefined,
          resize: () => undefined,
          display: () => undefined,
          credit: () => undefined,
          detach: () => undefined,
        },
      }
    },
  }
  const core = {
    state: () => ({ status: 'ready', version: 'test', coreId: 'core-fixture' }),
    ready: Promise.resolve(),
    connection: () => connection,
    terminals: () => mirror,
    onEvent: () => () => undefined,
    onTerminals: () => () => undefined,
    onState: () => () => undefined,
    close: () => undefined,
  } as unknown as CoreHost
  const handlers = new Map<string, (command: DevCommand) => Promise<unknown>>()
  const streamProviders = new Map<string, (session: unknown) => void>()
  const registration = registerTerminalRuntime({
    authority: {
      registerCommandProvider: (
        operation: string,
        handler: (command: DevCommand) => Promise<unknown>
      ) => handlers.set(operation, handler),
    } as never,
    gateway: {
      registerStreamHandler: (protocol: string, provider: (session: unknown) => void) =>
        streamProviders.set(protocol, provider),
    } as never,
    core,
    scope,
    runtimeRoot: '/var/tmp/adea-terminal-register-test',
    resolveWorktreeRoot: () => '/srv/project',
    shellIntegration: null,
    scheduleHeartbeat: () => () => undefined,
    now: () => Date.parse(OBSERVED_AT),
  })
  const command = (
    operation: string,
    body: Record<string, unknown>,
    resource?: DevCommand['resource']
  ): DevCommand => ({
    schemaVersion: 1,
    operation: operation as DevCommand['operation'],
    requestId: '00000000-0000-4000-8000-00000000aaaa',
    nonce: 'x',
    issuedAt: new Date(0).toISOString(),
    expiresAt: new Date(Date.parse(OBSERVED_AT) + 60_000).toISOString(),
    scope,
    capabilities: [],
    resource,
    body,
  })
  const list = async (body: Record<string, unknown>) =>
    (await handlers.get('dev.terminal.list')!(command('dev.terminal.list', body))) as {
      items: TerminalRecord[]
      observedAt: string
    }
  const resize = async (terminalId: string, generation: number) =>
    (await handlers.get('dev.terminal.resize')!(
      command(
        'dev.terminal.resize',
        { terminalId, expectedGeneration: generation, cols: 100, rows: 40 },
        { kind: 'terminal', id: terminalId, generation }
      )
    )) as TerminalRecord
  const detach = async (terminalId: string, generation: number) =>
    (await handlers.get('dev.terminal.detach')!(
      command(
        'dev.terminal.detach',
        { terminalId, expectedGeneration: generation },
        { kind: 'terminal', id: terminalId, generation }
      )
    )) as TerminalRecord
  /**
   * Opens a read stream on `index` and emits `chunks` output chunks (advancing its next sequence).
   */
  const emitReadOutput = async (index: number, chunks: number) => {
    const grant: DevStreamGrant = {
      schemaVersion: 1,
      grantId: `40000000-0000-4000-8000-${pad(index * 10 + chunks)}`,
      protocol: 'terminal-bytes-v1',
      channelId: '00000000-0000-4000-8000-00000000bbbb',
      scope,
      resource: { kind: 'terminal', id: terminalIdOf(index), generation: generationOf(index) },
      direction: 'read',
      fromSequence: '0',
      expiresAt: new Date(Date.parse(OBSERVED_AT) + 60_000).toISOString(),
      maxFrameBytes: 64 * 1024,
    }
    const frames: unknown[] = []
    const session = {
      grant,
      inbound: { accept: () => ({ ok: true }), markClosed: () => undefined },
      send: (frame: unknown) => frames.push(frame),
      close: () => undefined,
    }
    streamProviders.get('terminal-bytes-v1')!(session)
    await new Promise((resolve) => setTimeout(resolve, 0))
    const attachment = attachments.at(-1)!
    expect(attachment.address).toBe(`t${index + 1}`)
    for (let chunk = 0; chunk < chunks; chunk += 1)
      attachment.handlers.onData(new Uint8Array([0x41]))
    return frames
  }
  return { registration, mirror, list, resize, detach, emitReadOutput }
}

describe('terminal list and resize record projection', () => {
  test('filters and projects the same records, preserving status clipping, lastSeq and order', async () => {
    const f = fixture()
    try {
      const frames = await f.emitReadOutput(25, 3)
      // The read stream's own sequences are untouched by the projection optimization.
      expect(frames.map((frame) => (frame as { sequence: string }).sequence)).toEqual([
        '0',
        '1',
        '2',
      ])
      await f.emitReadOutput(25, 2)

      const byWorktree = await f.list({ worktreeId: worktreeIdOf(0) })
      const expectedWorktreeIds = Array.from({ length: 80 }, (_, position) =>
        terminalIdOf(position * 25)
      )
      expect(byWorktree.items.map((record) => record.id)).toEqual(expectedWorktreeIds)
      expect(byWorktree.observedAt).toBe(OBSERVED_AT)
      expect(byWorktree.items.find((record) => record.id === terminalIdOf(25))).toEqual({
        id: terminalIdOf(25),
        scope,
        runtimeSessionId: sessionIdOf(25),
        worktreeId: worktreeIdOf(0),
        sidecarId: 'core-fixture',
        processRecordId: processIdOf(25),
        state: 'running',
        health: 'healthy',
        lastSeq: '3',
        generation: generationOf(25),
      })

      const exited = await f.list({ worktreeId: worktreeIdOf(0), state: 'exited' })
      const expectedExited = Array.from({ length: 80 }, (_, position) => position * 25)
        .filter((index) => index % 11 === 0)
        .map(terminalIdOf)
      expect(exited.items.map((record) => record.id)).toEqual(expectedExited)

      const reported = await f.list({ runtimeSessionId: sessionIdOf(10) })
      expect(reported.items).toEqual([
        {
          id: terminalIdOf(10),
          scope,
          runtimeSessionId: sessionIdOf(10),
          worktreeId: worktreeIdOf(10),
          sidecarId: 'core-fixture',
          processRecordId: processIdOf(10),
          state: 'running',
          health: 'healthy',
          lastSeq: '0',
          generation: generationOf(10),
          agentStatus: {
            state: 'working',
            message: 'm'.repeat(200),
            app: 'a'.repeat(64),
          },
        },
      ])

      const profiled = await f.list({ runtimeSessionId: sessionIdOf(7) })
      expect(profiled.items[0]?.shellProfileId).toBe(profileIdOf(7))

      expect(
        await f.list({ worktreeId: worktreeIdOf(0), runtimeSessionId: sessionIdOf(10) })
      ).toEqual({
        items: [],
        observedAt: OBSERVED_AT,
      })

      // Resize keeps requireEntry's record and returns the same projection as detach.
      expect(await f.resize(terminalIdOf(10), generationOf(10))).toEqual(reported.items[0]!)
      expect(await f.detach(terminalIdOf(10), generationOf(10))).toEqual(reported.items[0]!)
      await expect(f.resize(terminalIdOf(10), generationOf(10) + 1)).rejects.toMatchObject({
        code: 'stale_generation',
      })
    } finally {
      f.registration.dispose()
    }
  })

  test('a filtered list and a resize scan the mirror and read sessions a bounded number of times', async () => {
    const f = fixture()
    try {
      await f.emitReadOutput(25, 2)
      await f.emitReadOutput(25, 3)
      f.mirror.reset()

      const values = spyOn(Map.prototype, 'values')
      let byWorktree: Awaited<ReturnType<typeof f.list>>
      try {
        byWorktree = await f.list({ worktreeId: worktreeIdOf(0) })
      } finally {
        values.mockRestore()
      }
      expect(byWorktree.items).toHaveLength(80)
      // One list scan of the 2,000 records; no per-record status lookup (all matching are
      // unreported) and no per-record scan of the read-session map (one pass for the batch).
      expect(f.mirror.valuesScans).toBe(1)
      expect(f.mirror.yields).toBe(TERMINAL_COUNT)
      expect(values.mock.calls.length).toBeLessThanOrEqual(6)

      f.mirror.reset()
      const reportedValues = spyOn(Map.prototype, 'values')
      let reported: Awaited<ReturnType<typeof f.list>>
      try {
        reported = await f.list({ runtimeSessionId: sessionIdOf(10) })
      } finally {
        reportedValues.mockRestore()
      }
      expect(reported.items).toHaveLength(1)
      // list + the one reported terminal's status lookup, not one per terminal.
      expect(f.mirror.valuesScans).toBe(2)
      expect(f.mirror.yields).toBe(TERMINAL_COUNT + 11)
      expect(reportedValues.mock.calls.length).toBeLessThanOrEqual(6)

      f.mirror.reset()
      const target = terminalIdOf(TERMINAL_COUNT - 1)
      const resized = await f.resize(target, generationOf(TERMINAL_COUNT - 1))
      expect(resized.id).toBe(target)
      // requireEntry and backend.resize each find the terminal once; no reply re-lookup or status scan.
      expect(f.mirror.valuesScans).toBe(2)
      expect(f.mirror.yields).toBe(2 * TERMINAL_COUNT)
    } finally {
      f.registration.dispose()
    }
  })
})
