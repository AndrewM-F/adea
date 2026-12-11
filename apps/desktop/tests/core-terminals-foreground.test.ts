// Dec 11: a terminal's session tab and pane title show the TUI it runs even when the command line
// cannot say (an `lg` alias for lazygit, the editor `git commit` opens). Herdr Core reports the
// process in each terminal's foreground; the backend passes on its name only, never its arguments,
// and none once the terminal's own shell is in front again. A fake Core host: no binary.
import { expect, test } from 'bun:test'
import type { Scope } from '../../../packages/types/src/dev-runtime'
import {
  createTerminalBackend,
  type TerminalForegroundNotice,
} from '../shell/src/dev-runtime/terminal/core-terminals'
import type { CoreHost, CoreTerminal } from '../shell/src/herdr-core'
import type { CoreEvent } from '../shell/src/herdr-core/types'

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

const name = 'b'.repeat(32)
const terminalId = `${name.slice(0, 8)}-${name.slice(8, 12)}-${name.slice(12, 16)}-${name.slice(16, 20)}-${name.slice(20)}`

const shell: CoreTerminal = {
  address: 't9',
  argv: ['/bin/zsh', '-l'],
  cols: 80,
  rows: 24,
  cwd: '/srv/project',
  created_ms: 1_000,
  keep: true,
  labels: {
    'adea.account': scope.accountId,
    'adea.workspace': scope.workspaceId,
    'adea.node': scope.runtimeNodeId,
    'adea.session': 'location-session',
    'adea.worktree': 'root',
    'adea.process': 'process-b',
    'adea.generation': '1',
  },
  name,
  pid: 40,
  reported: false,
  state: 'live',
  title: '',
  turn: 0,
}

function fakeCore(): { core: CoreHost; emit: (event: CoreEvent) => void } {
  const mirror = new Map([[shell.address, shell]])
  const listeners = new Set<(event: CoreEvent) => void>()
  const core = {
    state: () => ({ status: 'ready' }),
    ready: Promise.resolve(),
    connection: () => ({ request: async () => ({}) }),
    terminals: () => mirror,
    onEvent: (listener: (event: CoreEvent) => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    onTerminals: () => () => undefined,
    onState: () => () => undefined,
    close: () => undefined,
  } as unknown as CoreHost
  return { core, emit: (event) => listeners.forEach((listener) => listener(event)) }
}

test('the foreground process is passed on by name, and cleared when the shell is in front', () => {
  const { core, emit } = fakeCore()
  const backend = createTerminalBackend({ core, scope })
  const notices: TerminalForegroundNotice[] = []
  backend.onForeground((notice) => notices.push(notice))
  const foreground = (data: { pid: number; name: string; argv: string[] } | null) =>
    emit({
      type: 'foreground',
      terminal: 't9',
      seq: notices.length + 1,
      data: data && { ...data, cwd: '/srv/project' },
    })

  foreground({ pid: 41, name: 'lazygit', argv: ['lazygit', '--use-config-file=/secret'] })
  foreground({ pid: 42, name: '/usr/local/bin/nvim', argv: ['nvim', 'COMMIT_EDITMSG'] })
  foreground({ pid: 40, name: 'zsh', argv: ['-zsh'] })
  foreground(null)
  foreground({ pid: 43, name: 'bad\nname', argv: [] })

  expect(notices.map((notice) => notice.program)).toEqual([
    'lazygit',
    'nvim',
    undefined,
    undefined,
    undefined,
  ])
  expect(notices.every((notice) => notice.terminalId === terminalId)).toBe(true)
  expect(notices.every((notice) => notice.generation === 1)).toBe(true)
})

test('a foreground change on a terminal ADEA does not own is not passed on', () => {
  const { core, emit } = fakeCore()
  const backend = createTerminalBackend({ core, scope })
  const notices: TerminalForegroundNotice[] = []
  backend.onForeground((notice) => notices.push(notice))
  emit({
    type: 'foreground',
    terminal: 'elsewhere/t1',
    seq: 1,
    data: { pid: 2, name: 'btop', argv: [], cwd: '/' },
  })
  expect(notices).toEqual([])
})
