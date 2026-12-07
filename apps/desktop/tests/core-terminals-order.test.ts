// adea#346: a folder on an SSH machine names its terminals by position ("Terminal 1"), so the host
// lists them in the order they were made. Core's mirror is rebuilt from its snapshot on every
// (re)connection, and listing in mirror order renamed the terminals after a relaunch and moved
// another terminal's button under a click. A fake Core host: no binary, no machine.
import { describe, expect, test } from 'bun:test'
import type { Scope } from '../../../packages/types/src/dev-runtime'
import { createTerminalBackend } from '../shell/src/dev-runtime/terminal/core-terminals'
import type { CoreHost, CoreTerminal } from '../shell/src/herdr-core'

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

function terminal(address: string, name: string, createdMs: number): CoreTerminal {
  return {
    address,
    argv: [],
    cols: 80,
    rows: 24,
    cwd: '/srv/project',
    created_ms: createdMs,
    keep: true,
    labels: {
      'adea.account': scope.accountId,
      'adea.workspace': scope.workspaceId,
      'adea.node': scope.runtimeNodeId,
      'adea.session': 'location-session',
      'adea.worktree': 'root',
      'adea.process': `process-${name}`,
      'adea.generation': '1',
    },
    name,
    pid: null,
    reported: false,
    state: 'live',
    title: '',
    turn: 0,
  }
}

function fakeCore(records: readonly CoreTerminal[]): CoreHost {
  const mirror = new Map(records.map((record) => [record.address, record]))
  return {
    state: () => ({ status: 'ready' }),
    ready: Promise.resolve(),
    connection: () => {
      throw new Error('not used')
    },
    terminals: () => mirror,
    onEvent: () => () => undefined,
    onTerminals: () => () => undefined,
    onState: () => () => undefined,
    close: () => undefined,
  } as unknown as CoreHost
}

const name = (digit: string) => digit.repeat(32)
const id = (digit: string) => {
  const hex = name(digit)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

describe('the terminals the host lists', () => {
  test('come oldest first, whatever order Core’s mirror holds them in', () => {
    // As restored after a relaunch: the oldest shell (t7) last in the mirror.
    const backend = createTerminalBackend({
      core: fakeCore([
        terminal('vm103/t10', name('a'), 2_000),
        terminal('vm103/t11', name('b'), 3_000),
        terminal('vm103/t7', name('c'), 1_000),
      ]),
      scope,
    })
    expect(backend.list().map((entry) => entry.terminalId)).toEqual([id('c'), id('a'), id('b')])
  })

  test('made in the same millisecond, they follow Core’s numbering (t7 before t10)', () => {
    const backend = createTerminalBackend({
      core: fakeCore([
        terminal('vm103/t10', name('a'), 1_000),
        terminal('vm103/t7', name('c'), 1_000),
      ]),
      scope,
    })
    expect(backend.list().map((entry) => entry.terminalId)).toEqual([id('c'), id('a')])
  })
})
