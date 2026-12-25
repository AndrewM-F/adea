// adea#346: a location on an SSH machine shows one RuntimeTerminalPane and changes its terminalId
// as the person clicks the folder's terminal buttons. Going back to a terminal the pane resolved
// before skipped the Connecting state (it is drawn at once from the remembered record), and the
// terminal pane under it, which reads its connection once, stayed mounted: the button said
// "Terminal 1" while the screen and typed input were still the other terminal's (OpenCode's). The
// pane that shows a terminal is now its own for each terminal. The DOM is registered before the
// components load because Solid's browser build decides what it is when it is imported.
import { afterAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { DevCommand, DevReply, Scope, TerminalRecord } from '@adea-ai/types/dev-runtime'

import type { DevRuntimeService } from '../src/platform'

GlobalRegistrator.register()
// happy-dom has no font loading; the terminal waits on it before measuring glyphs.
if (!('fonts' in document))
  Object.defineProperty(document, 'fonts', {
    configurable: true,
    value: { check: () => true, load: async () => [] },
  })

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { RuntimeTerminalPane } = await import('../src/terminal/runtime-terminal-pane')
const { tuiBridge } = await import('../src/terminal/tui-bridge')
const { promisesSettled, until } = await import('./until')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000101',
  workspaceId: '00000000-0000-4000-8000-000000000102',
  runtimeNodeId: '00000000-0000-4000-8000-000000000103',
}
// A location's session and root, as an approved folder on an SSH machine has them.
const session = '00000000-0000-4000-8000-000000000104'
const root = '00000000-0000-4000-8000-000000000105'
const shellId = '00000000-0000-4000-8000-000000000106'
const opencodeId = '00000000-0000-4000-8000-000000000107'
const record = (id: string): TerminalRecord => ({
  id,
  scope,
  runtimeSessionId: session,
  worktreeId: root,
  sidecarId: 'sidecar',
  processRecordId: `process-${id}`,
  state: 'running',
  health: 'healthy',
  generation: 1,
  lastSeq: '0',
})

function reply(command: DevCommand, value: unknown): DevReply {
  return {
    schemaVersion: 1,
    operation: command.operation,
    requestId: command.requestId,
    ok: true,
    observedAt: '2026-12-07T00:00:00.000Z',
    value,
  } as DevReply
}

function fakeRuntime() {
  const lists: string[] = []
  const runtime = {
    state: () => ({ status: 'ready' }),
    execute: async (command: DevCommand) => {
      if (command.operation === 'dev.terminal.list') {
        lists.push(command.operation)
        return reply(command, {
          items: [record(shellId), record(opencodeId)],
          observedAt: '2026-12-07T00:00:00.000Z',
        })
      }
      if (command.operation === 'dev.terminal.shellProfiles') return reply(command, { items: [] })
      return { ok: false, error: { code: 'unsupported', message: command.operation } } as DevReply
    },
  } as unknown as DevRuntimeService
  return { runtime, lists }
}

describe('RuntimeTerminalPane switching between a location’s terminals (adea#346)', () => {
  test('going back to a terminal the pane showed before shows that terminal, not the last one', async () => {
    const { runtime, lists } = fakeRuntime()
    const [selected, setSelected] = createSignal(shellId)
    const container = document.createElement('div')
    document.body.appendChild(container)
    const dispose = render(
      () => (
        <RuntimeTerminalPane
          runtime={runtime}
          scope={scope}
          runtimeSessionId={session}
          worktreeId={root}
          terminalId={selected()}
          capabilityStatus="ready"
          canAttach
          canInput
        />
      ),
      container
    )
    // The mounted terminal pane offers its terminal's bridge: which one is registered is which
    // terminal the screen and the keyboard are wired to.
    const showing = () => ({
      shell: tuiBridge(shellId) !== undefined,
      opencode: tuiBridge(opencodeId) !== undefined,
    })

    await until(() => showing().shell, 'the shell on show')
    expect(showing()).toEqual({ shell: true, opencode: false })

    // OpenCode started: the location selects the new terminal.
    setSelected(opencodeId)
    await until(() => showing().opencode, 'OpenCode on show')
    expect(showing()).toEqual({ shell: false, opencode: true })

    // "Terminal 1" clicked: its record is remembered, so it is drawn at once.
    const before = lists.length
    setSelected(shellId)
    await until(() => lists.length > before, 'the check behind the remembered shell')
    await promisesSettled()
    expect(showing()).toEqual({ shell: true, opencode: false })

    // And back again, both now remembered.
    setSelected(opencodeId)
    await promisesSettled()
    expect(showing()).toEqual({ shell: false, opencode: true })
    dispose()
  })
})

describe('RuntimeTerminalPane opening beside the pane in use', () => {
  // Every terminal took the keyboard as it opened. After a reload the last pane to open had it,
  // not the one the person left, and a slow split pulled it out of the pane being typed in.
  test('takes the keyboard only when its pane is the focused one', async () => {
    const typingIn = document.createElement('input')
    document.body.appendChild(typingIn)
    const open = async (takesFocus: boolean) => {
      const { runtime } = fakeRuntime()
      const container = document.createElement('div')
      document.body.appendChild(container)
      typingIn.focus()
      const dispose = render(
        () => (
          <RuntimeTerminalPane
            runtime={runtime}
            scope={scope}
            runtimeSessionId={session}
            worktreeId={root}
            terminalId={shellId}
            capabilityStatus="ready"
            canAttach
            canInput
            takesFocus={() => takesFocus}
          />
        ),
        container
      )
      await until(() => tuiBridge(shellId) !== undefined, 'the shell on show')
      await until(() => container.querySelector('.xterm-screen') !== null, 'the open terminal')
      await promisesSettled()
      const focused = container.contains(document.activeElement)
      dispose()
      container.remove()
      return focused
    }
    expect(await open(false)).toBe(false)
    expect(await open(true)).toBe(true)
    typingIn.remove()
  })
})
