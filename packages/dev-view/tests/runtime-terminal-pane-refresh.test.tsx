// A capability re-read (ready, loading, ready again) for the terminal a pane already shows must
// not tear it down: the pane used to drop to "Connecting…", which unmounted the terminal and
// replayed its whole scrollback. Shell profiles are read once per runtime and scope and shared by
// every pane. The DOM is registered before the components load because Solid's browser build
// decides what it is when it is imported.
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
const { createSignal, flush, Show } = await import('solid-js')
const { RuntimeTerminalPane } = await import('../src/terminal/runtime-terminal-pane')
const { cachedShellProfiles } = await import('../src/terminal/shell-profiles')
const { promisesSettled, until } = await import('./until')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const session = '00000000-0000-4000-8000-000000000004'
const worktree = '00000000-0000-4000-8000-000000000005'
const terminalId = '00000000-0000-4000-8000-000000000006'
const terminal: TerminalRecord = {
  id: terminalId,
  scope,
  runtimeSessionId: session,
  worktreeId: worktree,
  sidecarId: 'sidecar',
  processRecordId: 'process',
  state: 'running',
  health: 'healthy',
  generation: 12,
  lastSeq: '33',
}

function reply(command: DevCommand, value: unknown): DevReply {
  return {
    schemaVersion: 1,
    operation: command.operation,
    requestId: command.requestId,
    ok: true,
    observedAt: '2026-11-12T00:00:00.000Z',
    value,
  } as DevReply
}

function fakeRuntime() {
  const operations: string[] = []
  const runtime = {
    state: () => ({ status: 'ready' }),
    execute: async (command: DevCommand) => {
      operations.push(command.operation)
      if (command.operation === 'dev.terminal.list')
        return reply(command, { items: [terminal], observedAt: '2026-11-12T00:00:00.000Z' })
      if (command.operation === 'dev.terminal.shellProfiles')
        return reply(command, { items: [{ id: 'zsh', label: 'zsh' }] })
      return { ok: false, error: { code: 'unsupported', message: command.operation } } as DevReply
    },
  } as unknown as DevRuntimeService
  return { runtime, operations }
}

describe('RuntimeTerminalPane across a capability re-read', () => {
  test('a ready, loading, ready flip for the same terminal neither reconnects nor shows Connecting', async () => {
    const { runtime, operations } = fakeRuntime()
    const [status, setStatus] = createSignal<'loading' | 'ready' | 'unavailable'>('ready')
    const container = document.createElement('div')
    document.body.appendChild(container)
    const dispose = render(
      () => (
        <RuntimeTerminalPane
          runtime={runtime}
          scope={scope}
          runtimeSessionId={session}
          worktreeId={worktree}
          terminalId={terminalId}
          capabilityStatus={status()}
          canAttach
          canInput
        />
      ),
      container
    )
    const lists = () => operations.filter((operation) => operation === 'dev.terminal.list').length
    await until(() => lists() >= 1, 'the terminal read')
    // Its code loads on demand, which can take longer than the read.
    await until(() => container.querySelector('.dev-terminal-pane') !== null, 'the terminal pane')
    await promisesSettled()
    // The fake has no stream transport, so the closed stream may trigger a status recheck: the
    // first comes 400 ms later, well after this test's own reads have settled.
    const initialLists = lists()
    setStatus('loading')
    // The connecting state is a spinner in the middle of the pane; the terminal stays instead.
    expect(container.querySelector('[data-slot="loading-indicator"]')).toBeNull()
    expect(container.querySelector('.dev-terminal-pane')).not.toBeNull()
    setStatus('ready')
    // A reconnect would read the terminal again through promises alone.
    await promisesSettled()
    expect(lists()).toBe(initialLists)
    dispose()
  })
})

// Feedback 2026-12-02: switching back to a session waited for a full terminal list read before
// the pane drew anything. A terminal the pane resolved before is drawn at once and checked behind.
/** The pane's own waiting state (before it has a terminal), whatever it shows. */
const connecting = (container: HTMLElement) =>
  container.querySelector('div[data-state="loading"]') !== null

describe('RuntimeTerminalPane switching back to a session', () => {
  test('a terminal resolved before is shown at once, then checked again without reconnecting', async () => {
    const { runtime, operations } = fakeRuntime()
    const mount = () => {
      const container = document.createElement('div')
      document.body.appendChild(container)
      const dispose = render(
        () => (
          <RuntimeTerminalPane
            runtime={runtime}
            scope={scope}
            runtimeSessionId={session}
            worktreeId={worktree}
            terminalId={terminalId}
            capabilityStatus="ready"
            canAttach
            canInput
          />
        ),
        container
      )
      return { container, dispose }
    }
    const lists = () => operations.filter((operation) => operation === 'dev.terminal.list').length
    const first = mount()
    expect(connecting(first.container)).toBe(true)
    await until(() => lists() >= 1, 'the first terminal read')
    await promisesSettled()
    first.dispose()

    const before = lists()
    const second = mount()
    // Drawn before any read: no Connecting state in between.
    expect(connecting(second.container)).toBe(false)
    await until(() => lists() > before, 'the check behind the shown terminal')
    await promisesSettled()
    expect(connecting(second.container)).toBe(false)
    second.dispose()
  })
})

describe('shell profile cache', () => {
  test('panes on one runtime and scope share one read, and an empty answer is not kept', async () => {
    let reads = 0
    let answer: unknown[] = []
    const runtime = {}
    const execute = async (command: DevCommand) => {
      reads += 1
      return reply(command, { items: answer })
    }
    expect(await cachedShellProfiles({ runtime, execute, scope })).toEqual([])
    answer = [{ id: 'zsh', label: 'zsh' }]
    const [first, second] = await Promise.all([
      cachedShellProfiles({ runtime, execute, scope }),
      cachedShellProfiles({ runtime, execute, scope }),
    ])
    expect(first).toEqual(answer)
    expect(second).toBe(first)
    await cachedShellProfiles({ runtime, execute, scope })
    expect(reads).toBe(2)
    // Another runtime is its own cache.
    await cachedShellProfiles({ runtime: {}, execute, scope })
    expect(reads).toBe(3)
  })
})

describe('RuntimeTerminalPane harness launch cover', () => {
  test('notifying onLaunchingHarnessSeen does not write during render', async () => {
    const { runtime } = fakeRuntime()
    const [seen, setSeen] = createSignal(false)
    const [shown, setShown] = createSignal(true)
    const order: string[] = []
    const container = document.createElement('div')
    document.body.appendChild(container)
    function HarnessPane() {
      const pane = RuntimeTerminalPane({
        runtime,
        scope,
        runtimeSessionId: session,
        worktreeId: worktree,
        terminalId,
        launchingHarness: true,
        onLaunchingHarnessSeen: () => {
          order.push('notified')
          setSeen(true)
        },
        capabilityStatus: 'ready',
        canAttach: true,
        canInput: true,
      })
      order.push('render returned')
      return pane
    }
    const dispose = render(
      () => (
        <Show when={shown()}>
          <HarnessPane />
        </Show>
      ),
      container
    )
    try {
      flush()
      expect(seen()).toBe(true)
      expect(order).toEqual(['render returned', 'notified'])
      setShown(false)
    } finally {
      dispose()
      container.remove()
    }
  })
})
