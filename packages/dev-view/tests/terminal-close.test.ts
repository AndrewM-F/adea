import { describe, expect, test } from 'bun:test'
import type {
  DevCommand,
  DevReply,
  PaneLeaf,
  PaneNode,
  Scope,
  TerminalRecord,
} from '@adea-ai/types/dev-runtime'

import {
  TERMINAL_PLACEHOLDER_PREFIX,
  createExclusiveRunner,
  endedTerminalLeafId,
  isTerminalPlaceholderLeaf,
  launchWithin,
  replaceLeaf,
  terminalReachable,
  terminalsLeftBehind,
  terminatesOnLastClose,
} from '../src/terminal/terminal-close'
import {
  createSessionTerminal,
  openCreatedTerminal,
  openTerminal,
  openTerminalResult,
  terminateSessionTerminal,
} from '../src/terminal/open-terminal'
import { cachedShellProfiles } from '../src/terminal/shell-profiles'

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const session = '00000000-0000-4000-8000-000000000004'
const worktree = '00000000-0000-4000-8000-000000000005'
const primary = '00000000-0000-4000-8000-000000000006'
const other = '00000000-0000-4000-8000-000000000007'

function terminalLeaf(overrides: Partial<PaneLeaf> = {}): PaneLeaf {
  return { kind: 'leaf', id: 'dev-terminal', pane: 'terminal', ...overrides }
}
function record(overrides: Partial<TerminalRecord> = {}): TerminalRecord {
  return {
    id: primary,
    scope,
    runtimeSessionId: session,
    worktreeId: worktree,
    sidecarId: 'sidecar',
    processRecordId: 'process',
    state: 'running',
    health: 'healthy',
    generation: 12,
    lastSeq: '33',
    ...overrides,
  }
}
function success(command: DevCommand, value: unknown): DevReply {
  return {
    schemaVersion: 1,
    operation: command.operation,
    requestId: command.requestId,
    ok: true,
    observedAt: '2026-10-07T20:00:00.000Z',
    value,
  }
}
function failure(command: DevCommand, code = 'unavailable'): DevReply {
  return {
    schemaVersion: 1,
    operation: command.operation,
    requestId: command.requestId,
    ok: false,
    error: { code, retryable: false, message: 'denied', observedAt: '2026-10-07T20:00:00.000Z' },
  } as DevReply
}

const decision = (closedLeaf: PaneLeaf, overrides: { leafCountBefore?: number } = {}) =>
  terminatesOnLastClose({
    leafCountBefore: overrides.leafCountBefore ?? 1,
    closedLeaf,
    primaryTerminalId: primary,
  })

describe('terminatesOnLastClose', () => {
  test('terminates when the last leaf bound the primary, explicitly or as the first unbound leaf', () => {
    expect(decision(terminalLeaf({ resourceId: primary }))).toBe(true)
    expect(decision(terminalLeaf({ resourceId: undefined }))).toBe(true)
  })

  test('never terminates while another leaf remains in the center', () => {
    expect(decision(terminalLeaf({ resourceId: primary }), { leafCountBefore: 2 })).toBe(false)
  })

  test('never terminates a leaf bound to a split terminal that is not the primary', () => {
    expect(decision(terminalLeaf({ resourceId: other }))).toBe(false)
  })

  test('never terminates without a projected primary or on an editor leaf', () => {
    expect(
      terminatesOnLastClose({
        leafCountBefore: 1,
        closedLeaf: terminalLeaf(),
        primaryTerminalId: undefined,
      })
    ).toBe(false)
    expect(
      decision({ kind: 'leaf', id: 'dev-editor-1', pane: 'editor', resourceId: primary })
    ).toBe(false)
  })
})

describe('isTerminalPlaceholderLeaf', () => {
  test('matches only terminal leaves carrying the close placeholder prefix', () => {
    expect(isTerminalPlaceholderLeaf(terminalLeaf({ id: `${TERMINAL_PLACEHOLDER_PREFIX}1` }))).toBe(
      true
    )
    expect(isTerminalPlaceholderLeaf(terminalLeaf({ id: 'dev-terminal' }))).toBe(false)
    expect(
      isTerminalPlaceholderLeaf({
        kind: 'leaf',
        id: `${TERMINAL_PLACEHOLDER_PREFIX}1`,
        pane: 'editor',
      })
    ).toBe(false)
  })
})

describe('terminateSessionTerminal', () => {
  test('revalidates the record then issues the privileged terminate with its generation', async () => {
    const commands: DevCommand[] = []
    const freed = await terminateSessionTerminal({
      scope,
      runtimeSessionId: session,
      worktreeId: worktree,
      terminalId: primary,
      execute: async (command) => {
        commands.push(command)
        return commands.length === 1
          ? success(command, { items: [record()], observedAt: '2026-10-07T20:00:00.000Z' })
          : success(command, record({ state: 'terminating' }))
      },
    })
    expect(freed).toBe(true)
    expect(commands.map((command) => command.operation)).toEqual([
      'dev.terminal.list',
      'dev.terminal.terminate',
    ])
    const terminate = commands[1]!
    expect(terminate.body).toEqual({
      terminalId: primary,
      expectedGeneration: 12,
      confirmationId: `close-${primary}-12`,
    })
    expect(terminate.resource).toEqual({ kind: 'terminal', id: primary, generation: 12 })
    expect(terminate.capabilities).toEqual(['dev.terminal.manage'])
  })

  test('issues nothing when the terminal record can no longer be verified', async () => {
    const commands: DevCommand[] = []
    const freed = await terminateSessionTerminal({
      scope,
      runtimeSessionId: session,
      worktreeId: worktree,
      terminalId: primary,
      execute: async (command) => {
        commands.push(command)
        return success(command, { items: [], observedAt: '2026-10-07T20:00:00.000Z' })
      },
    })
    expect(freed).toBe(false)
    expect(commands.map((command) => command.operation)).toEqual(['dev.terminal.list'])
  })

  test('reports the host refusal instead of throwing', async () => {
    const freed = await terminateSessionTerminal({
      scope,
      runtimeSessionId: session,
      worktreeId: worktree,
      terminalId: primary,
      execute: async (command) =>
        command.operation === 'dev.terminal.terminate'
          ? failure(command, 'permission_denied')
          : success(command, { items: [record()], observedAt: '2026-10-07T20:00:00.000Z' }),
    })
    expect(freed).toBe(false)
  })
})

describe('createSessionTerminal', () => {
  test('creates one instance in the selected session worktree and returns its record', async () => {
    const commands: DevCommand[] = []
    const created = await createSessionTerminal({
      scope,
      runtimeSessionId: session,
      worktreeId: worktree,
      execute: async (command) => {
        commands.push(command)
        return success(command, record({ id: other, generation: 3, state: 'running' }))
      },
    })
    expect(created).toEqual({ status: 'ready', terminal: record({ id: other, generation: 3 }) })
    const command = commands[0]!
    expect(command.operation).toBe('dev.terminal.create')
    expect(command.body).toEqual({
      runtimeSessionId: session,
      worktreeId: worktree,
      cols: 80,
      rows: 24,
      promptMode: 'adea',
    })
    expect(command.capabilities).toEqual(['dev.terminal.manage'])
    expect(command.resource).toBeUndefined()
  })

  test('passes the chosen shell profile through to the create command', async () => {
    const commands: DevCommand[] = []
    const shell = '00000000-0000-4000-8000-00000000d002'
    await createSessionTerminal({
      scope,
      runtimeSessionId: session,
      worktreeId: worktree,
      shellProfileId: shell,
      execute: async (command) => {
        commands.push(command)
        return success(command, record({ id: other, shellProfileId: shell }))
      },
    })
    expect(commands[0]!.body).toEqual({
      runtimeSessionId: session,
      worktreeId: worktree,
      cols: 80,
      rows: 24,
      shellProfileId: shell,
      promptMode: 'adea',
    })
  })

  test('fails closed on a refusal, a malformed record, or a thrown transport', async () => {
    const refusal = await createSessionTerminal({
      scope,
      runtimeSessionId: session,
      worktreeId: worktree,
      execute: async (command) => failure(command),
    })
    // The runtime's reason is kept, so the refusal shown to the person names what to fix.
    expect(refusal).toEqual({ status: 'unavailable', reason: 'unavailable', message: 'denied' })
    const malformed = await createSessionTerminal({
      scope,
      runtimeSessionId: session,
      worktreeId: worktree,
      execute: async (command) => success(command, { id: '', generation: 1 }),
    })
    expect(malformed).toEqual({ status: 'unavailable', reason: 'incompatible' })
    const thrown = await createSessionTerminal({
      scope,
      runtimeSessionId: session,
      worktreeId: worktree,
      execute: async () => {
        throw new Error('transport down')
      },
    })
    expect(thrown).toEqual({
      status: 'unavailable',
      reason: 'unavailable',
      message: 'transport down',
    })
  })
})

describe('openTerminalResult', () => {
  test('a refusal is a failure that carries the runtime reason; an opened terminal is not', () => {
    expect(
      openTerminalResult({
        status: 'unavailable',
        reason: 'not_found',
        message: 'Project folder is missing: /private/tmp/gone',
      })
    ).toEqual({
      ok: false,
      message:
        'The runtime could not open a new terminal: Project folder is missing: /private/tmp/gone',
    })
    expect(openTerminalResult({ status: 'unavailable', reason: 'unavailable' })).toEqual({
      ok: false,
      message: 'The runtime could not open a new terminal.',
    })
    expect(openTerminalResult({ status: 'attached', terminal: record({ id: other }) })).toEqual({
      ok: true,
      message: 'New terminal opened',
    })
  })
})

describe('replaceLeaf', () => {
  test('swaps one leaf and keeps every other node untouched', () => {
    const survivor = terminalLeaf({ id: 'survivor', resourceId: other })
    const center = {
      kind: 'split',
      id: 'split-1',
      direction: 'row',
      ratio: 0.4,
      children: [
        terminalLeaf({ id: 'gone' }),
        {
          kind: 'split',
          id: 'split-2',
          direction: 'column',
          ratio: 0.7,
          children: [survivor, terminalLeaf({ id: 'gone-2' })],
        },
      ],
    } as const
    const next = replaceLeaf(center, 'gone-2', terminalLeaf({ id: 'fresh', resourceId: primary }))
    expect(next).toEqual({
      kind: 'split',
      id: 'split-1',
      direction: 'row',
      ratio: 0.4,
      children: [
        terminalLeaf({ id: 'gone' }),
        {
          kind: 'split',
          id: 'split-2',
          direction: 'column',
          ratio: 0.7,
          children: [survivor, terminalLeaf({ id: 'fresh', resourceId: primary })],
        },
      ],
    })
  })

  test('leaves the tree unchanged when the id is absent', () => {
    const center = terminalLeaf()
    expect(replaceLeaf(center, 'missing', terminalLeaf({ id: 'fresh' }))).toBe(center)
  })
})

const ready = async () => ({ status: 'ready' as const, terminal: record({ id: other }) })

describe('openCreatedTerminal', () => {
  test('binds the created terminal while the requesting view still holds', async () => {
    const attached: string[] = []
    const outcome = await openCreatedTerminal({
      create: ready,
      canAttach: () => true,
      attach: (terminal) => attached.push(terminal.id),
      discard: async () => {
        throw new Error('must not end a terminal that was bound')
      },
    })
    expect(outcome.status).toBe('attached')
    expect(attached).toEqual([other])
  })

  test('a session switch during the create ends the new terminal instead of binding it', async () => {
    let selected = session
    const attached: string[] = []
    const discarded: string[] = []
    const outcome = await openCreatedTerminal({
      create: async () => {
        selected = 'another-session'
        return ready()
      },
      canAttach: () => selected === session,
      attach: (terminal) => attached.push(terminal.id),
      discard: async (terminal) => {
        discarded.push(terminal.id)
        return true
      },
    })
    expect(outcome.status).toBe('discarded')
    expect(attached).toEqual([])
    expect(discarded).toEqual([other])
  })

  test('a pane limit reached during the create ends the new terminal', async () => {
    let panes = 7
    const attached: string[] = []
    const discarded: string[] = []
    const outcome = await openCreatedTerminal({
      create: async () => {
        panes = 8
        return ready()
      },
      canAttach: () => panes < 8,
      attach: (terminal) => attached.push(terminal.id),
      discard: async (terminal) => {
        discarded.push(terminal.id)
        return true
      },
    })
    expect(outcome.status).toBe('discarded')
    expect(attached).toEqual([])
    expect(discarded).toEqual([other])
  })

  test('reports a terminal it could not end, so it is never left running silently', async () => {
    for (const discard of [async () => false, async () => Promise.reject(new Error('down'))]) {
      const outcome = await openCreatedTerminal({
        create: ready,
        canAttach: () => false,
        attach: () => {},
        discard,
      })
      expect(outcome).toEqual({ status: 'orphaned', terminal: record({ id: other }) })
    }
  })

  test('passes a failed create through without attaching or ending anything', async () => {
    const outcome = await openCreatedTerminal({
      create: async () => ({ status: 'unavailable' as const, reason: 'unavailable' as const }),
      canAttach: () => true,
      attach: () => {
        throw new Error('nothing to bind')
      },
      discard: async () => {
        throw new Error('nothing to end')
      },
    })
    expect(outcome).toEqual({ status: 'unavailable', reason: 'unavailable' })
  })
})

describe('createExclusiveRunner', () => {
  test('two overlapping picks start one create; a later pick runs after it settles', async () => {
    const runner = createExclusiveRunner()
    let creates = 0
    const { promise: gate, resolve: release } = Promise.withResolvers<void>()
    const pick = () =>
      runner.run(async () => {
        creates += 1
        await gate
        return creates
      })
    const first = pick()
    const second = pick()
    expect(runner.running()).toBe(true)
    release()
    expect(await first).toBe(1)
    expect(await second).toBeUndefined()
    expect(creates).toBe(1)
    expect(runner.running()).toBe(false)
    release()
    expect(await pick()).toBe(2)
  })

  test('says it is free only once the next task can start', async () => {
    const seen: [running: boolean, free: boolean][] = []
    const runner = createExclusiveRunner((running) => seen.push([running, !runner.running()]))
    await runner.run(async () => undefined)
    expect(seen).toEqual([
      [true, false],
      [false, true],
    ])
  })

  test('releases after a task throws', async () => {
    const runner = createExclusiveRunner()
    await runner
      .run(async () => {
        throw new Error('boom')
      })
      .catch(() => undefined)
    expect(runner.running()).toBe(false)
  })
})

describe('openTerminal shell list', () => {
  test('a new terminal with the device default reuses the shell list the panes read', async () => {
    const operations: string[] = []
    const execute = async (command: DevCommand): Promise<DevReply> => {
      operations.push(command.operation)
      if (command.operation === 'dev.terminal.shellProfiles')
        return success(command, { items: [{ id: 'zsh' }] })
      return success(command, record({ id: other }))
    }
    const runtime = {}
    await cachedShellProfiles({ runtime, execute, scope })
    await openTerminal({
      runtime,
      execute,
      scope,
      runtimeSessionId: session,
      worktreeId: worktree,
      shellProfileId: 'device-default',
      canAttach: () => true,
      attach: () => undefined,
    })
    expect(
      operations.filter((operation) => operation === 'dev.terminal.shellProfiles')
    ).toHaveLength(1)
  })
})

/** A launch that honours the fence: aborted before `dispatch`, it answers without dispatching. */
function fencedLaunch(read: Promise<void>, answer: Promise<string>) {
  let dispatched = 0
  const start = async (signal: AbortSignal) => {
    const fenced = await Promise.race([
      read.then(() => false),
      new Promise<boolean>((resolve) => {
        signal.addEventListener('abort', () => resolve(true), { once: true })
      }),
    ])
    if (fenced || signal.aborted) return 'fenced'
    dispatched += 1
    return answer
  }
  return { start, dispatched: () => dispatched }
}

const openInClosedSession = (items: readonly TerminalRecord[]) =>
  openTerminal({
    scope,
    runtimeSessionId: session,
    worktreeId: worktree,
    shellProfileId: 'login',
    canAttach: () => false,
    attach: () => {
      throw new Error('nothing to bind')
    },
    execute: async (command) => {
      if (command.operation === 'dev.terminal.create')
        return success(command, record({ id: other }))
      if (command.operation === 'dev.terminal.list')
        return success(command, { items, observedAt: '2026-10-07T20:00:00.000Z' })
      return failure(command, 'permission_denied')
    },
  })

describe('a session closed while its terminal starts', () => {
  test('is no failure once the close has ended the terminal', async () => {
    expect((await openInClosedSession([])).ok).toBe(true)
    expect((await openInClosedSession([record({ id: other, state: 'exited' })])).ok).toBe(true)
  })

  test('still says so when the terminal goes on running', async () => {
    expect(await openInClosedSession([record({ id: other })])).toEqual({
      ok: false,
      message: 'Couldn’t close the new terminal. End it from the list.',
    })
  })
})

describe('launchWithin', () => {
  test('an answer in time settles, and a rejection still rejects', async () => {
    expect(await launchWithin(async () => 'ok', 1000)).toEqual({ kind: 'settled', value: 'ok' })
    await expect(launchWithin(() => Promise.reject(new Error('no')), 1000)).rejects.toThrow('no')
  })

  test('a deadline during the pre-launch read fences it: no dispatch, even once the read answers', async () => {
    const read = Promise.withResolvers<void>()
    const launch = fencedLaunch(read.promise, Promise.resolve('terminal'))
    const runner = createExclusiveRunner()
    expect(await runner.run(() => launchWithin(launch.start, 5))).toEqual({
      kind: 'settled',
      value: 'fenced',
    })
    expect(runner.running()).toBe(false)
    read.resolve()
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(launch.dispatched()).toBe(0)
  })

  test('a deadline after dispatch frees the runner and keeps the late answer', async () => {
    const answer = Promise.withResolvers<string>()
    const launch = fencedLaunch(Promise.resolve(), answer.promise)
    const runner = createExclusiveRunner()
    const outcome = await runner.run(() => launchWithin(launch.start, 5))
    expect(outcome?.kind).toBe('dispatched')
    expect(runner.running()).toBe(false)
    expect(launch.dispatched()).toBe(1)
    answer.resolve('terminal')
    expect(outcome?.kind === 'dispatched' && (await outcome.late)).toBe('terminal')
  })
})

const boundLeaf = (id: string, resourceId?: string): PaneLeaf => ({
  kind: 'leaf',
  id,
  pane: 'terminal',
  ...(resourceId !== undefined ? { resourceId } : {}),
})
const rowOf = (id: string, first: PaneLeaf, second: PaneLeaf) => ({
  kind: 'split' as const,
  id,
  direction: 'row' as const,
  ratio: 0.5,
  children: [first, second] as [PaneLeaf, PaneLeaf],
})

const listed = (command: DevCommand) =>
  success(command, { items: [record()], observedAt: '2026-10-07T20:00:00.000Z' })

describe('terminals whose pane is gone for good', () => {
  const shell = boundLeaf('dev-terminal-1', 'shell')
  const harness = boundLeaf('dev-terminal-2', 'harness')
  const open = { center: rowOf('dev-split-2', shell, harness), closed: [] }
  // Cmd+W on the harness pane: the layout before it is kept, so Reopen pane can bring it back.
  const closed = { center: shell, closed: [{ center: open.center }] }

  test('closing a pane ends its terminal, even while the pane can be reopened', () => {
    expect(
      terminalsLeftBehind({ before: open, after: closed, primaryTerminalId: undefined })
    ).toEqual(['harness'])
    // Reopening brings the pane back; nothing more is ended.
    expect(
      terminalsLeftBehind({ before: closed, after: open, primaryTerminalId: undefined })
    ).toEqual([])
  })

  test('a split after the close lists nothing again', () => {
    const fresh = boundLeaf('dev-terminal-3', 'fresh')
    const split = { center: rowOf('dev-split-3', shell, fresh), closed: [] }
    expect(
      terminalsLeftBehind({ before: closed, after: split, primaryTerminalId: undefined })
    ).toEqual([])
  })

  test('a terminal still shown in another pane, and the primary terminal, are never listed', () => {
    const twice = {
      center: rowOf('dev-split-4', harness, boundLeaf('dev-pane-4', 'harness')),
      closed: [],
    }
    const once = { center: harness, closed: [] }
    expect(
      terminalsLeftBehind({ before: twice, after: once, primaryTerminalId: undefined })
    ).toEqual([])
    const gone = { center: boundLeaf('dev-terminal-5', 'other'), closed: [] }
    expect(terminalsLeftBehind({ before: open, after: gone, primaryTerminalId: 'shell' })).toEqual([
      'harness',
    ])
    expect(
      terminalsLeftBehind({ before: open, after: open, primaryTerminalId: undefined })
    ).toEqual([])
  })

  test('a new terminal refills the pane of an exited one, the focused pane first', () => {
    const leaves = [boundLeaf('a', 'one'), boundLeaf('b'), boundLeaf('c', 'three')]
    const pick = (focusedLeafId: string, ended: string[], primaryTerminalId?: string) =>
      endedTerminalLeafId({ leaves, focusedLeafId, primaryTerminalId, ended: new Set(ended) })
    expect(pick('a', [])).toBeUndefined()
    expect(pick('a', ['three'])).toBe('c')
    expect(pick('c', ['one', 'three'])).toBe('c')
    // An unbound pane shows the primary terminal.
    expect(pick('a', ['primary'], 'primary')).toBe('b')
    expect(pick('a', ['primary'])).toBeUndefined()
    expect(
      endedTerminalLeafId({
        leaves: [boundLeaf(`${TERMINAL_PLACEHOLDER_PREFIX}1`)],
        focusedLeafId: 'x',
        primaryTerminalId: 'primary',
        ended: new Set(['primary']),
      })
    ).toBeUndefined()
  })

  test('a queued cleanup is dropped when the terminal has a pane again before it is sent', async () => {
    // Cmd+W on the harness pane queues its cleanup.
    let layout: { center: PaneNode; closed: { center: PaneNode }[] } = closed
    expect(
      terminalsLeftBehind({ before: open, after: closed, primaryTerminalId: undefined })
    ).toEqual(['harness'])
    const split = {
      center: rowOf('dev-split-3', shell, boundLeaf('dev-terminal-3', 'fresh')),
      closed: [],
    }

    const commands: DevCommand[] = []
    let answerList!: (reply: DevReply) => void
    const run = (terminalId: string) =>
      terminateSessionTerminal({
        scope,
        runtimeSessionId: session,
        worktreeId: worktree,
        terminalId,
        stillWanted: () => !terminalReachable(layout, terminalId),
        execute: (command) => {
          commands.push(command)
          if (command.operation !== 'dev.terminal.list')
            return Promise.resolve(success(command, record({ state: 'terminating' })))
          return new Promise<DevReply>((resolve) => {
            answerList = (reply) => resolve(reply)
          })
        },
      })
    // While the record is being read, the default harness is asked for: its run is still alive, so
    // the same terminal is shown again in a new pane.
    const pending = run(primary)
    layout = {
      center: rowOf('dev-split-4', split.center.children[0], boundLeaf('dev-terminal-4', primary)),
      closed: [],
    }
    answerList(listed(commands[0]!))
    expect(await pending).toBe(false)
    expect(commands.map((command) => command.operation)).toEqual(['dev.terminal.list'])

    // A terminal that is still left behind when its record arrives is ended as before.
    commands.length = 0
    layout = split
    const orphan = run(primary)
    answerList(listed(commands[0]!))
    expect(await orphan).toBe(true)
    expect(commands.map((command) => command.operation)).toEqual([
      'dev.terminal.list',
      'dev.terminal.terminate',
    ])
  })
})
