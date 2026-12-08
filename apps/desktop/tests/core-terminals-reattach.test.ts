// adea#348 Q36: after a graceful quit and relaunch the redrawn history of a shell with a wide prompt
// lost output and gained a stray prompt line. Herdr Core sets a terminal nobody views to its
// headless size (200x120) and replays the screen at the size a viewer attaches with; the app
// attached there and resized to the pane only after the replay. A fake Core host: no binary.
import { describe, expect, test } from 'bun:test'
import type { Scope } from '../../../packages/types/src/dev-runtime'
import { createTerminalBackend } from '../shell/src/dev-runtime/terminal/core-terminals'
import type { CoreHost, CoreTerminal } from '../shell/src/herdr-core'

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

const name = 'a'.repeat(32)
const terminalId = `${name.slice(0, 8)}-${name.slice(8, 12)}-${name.slice(12, 16)}-${name.slice(16, 20)}-${name.slice(20)}`

/** As Core lists a kept shell after the app quit: no viewer, so at Core's headless size. */
const detached: CoreTerminal = {
  address: 't7',
  argv: [],
  cols: 200,
  rows: 120,
  cwd: '/srv/project',
  created_ms: 1_000,
  keep: true,
  labels: {
    'adea.account': scope.accountId,
    'adea.workspace': scope.workspaceId,
    'adea.node': scope.runtimeNodeId,
    'adea.session': 'location-session',
    'adea.worktree': 'root',
    'adea.process': 'process-a',
    'adea.generation': '1',
  },
  name,
  pid: null,
  reported: false,
  state: 'live',
  title: '',
  turn: 0,
}

type Wire = Array<
  | { kind: 'attach'; params: Record<string, unknown> }
  | { kind: 'resize'; cols: number; rows: number }
>

function fakeCore(wire: Wire): CoreHost {
  const mirror = new Map([[detached.address, detached]])
  const connection = {
    request: async () => ({}),
    attach: async (params: Record<string, unknown>) => {
      wire.push({ kind: 'attach', params })
      return {
        terminal: detached,
        stream: {
          channel: 1,
          write: () => undefined,
          resize: (cols: number, rows: number) => wire.push({ kind: 'resize', cols, rows }),
          credit: () => undefined,
          detach: () => undefined,
        },
      }
    },
  }
  return {
    state: () => ({ status: 'ready' }),
    ready: Promise.resolve(),
    connection: () => connection,
    terminals: () => mirror,
    onEvent: () => () => undefined,
    onTerminals: () => () => undefined,
    onState: () => () => undefined,
    close: () => undefined,
  } as unknown as CoreHost
}

const handlers = { onData: () => undefined, onClose: () => undefined }

describe('a relaunched pane attaching to a kept shell', () => {
  test('attaches at the pane size it reported first, so Core replays at that size', async () => {
    const wire: Wire = []
    const backend = createTerminalBackend({ core: fakeCore(wire), scope })
    // The pane's size reaches the host before the read stream attaches (runtime-connection.ts).
    backend.resize(terminalId, 100, 30)
    const viewer = await backend.attach(terminalId, handlers, { history: 1000 })
    // No resize after the replay: the first paint already has the pane's size.
    expect(wire).toEqual([
      { kind: 'attach', params: { terminal: 't7', cols: 100, rows: 30, history: 1000 } },
    ])
    viewer.resize(100, 30)
    expect(wire.at(-1)).toEqual({ kind: 'resize', cols: 100, rows: 30 })
  })

  test('without a size from the pane it takes the size Core reports, and no scrollback unless asked', async () => {
    const wire: Wire = []
    const backend = createTerminalBackend({ core: fakeCore(wire), scope })
    await backend.attach(terminalId, handlers)
    expect(wire).toEqual([{ kind: 'attach', params: { terminal: 't7', cols: 200, rows: 120 } }])
  })
})
