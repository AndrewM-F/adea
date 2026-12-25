// Live cert 2026-11-27 (dev session, main e1468baed): after the harness process in a terminal was
// killed, the pane read "Disconnected. Reconnecting…" until the view was reloaded, and only then
// "This terminal has ended.". The stream closing is followed by a read of the terminal's record;
// once the host says the process exited the pane says so at once, keeping the last output. The DOM
// is registered before the components load because Solid's browser build decides what it is when
// it is imported.
import { afterAll, afterEach, beforeEach, expect, jest, test } from 'bun:test'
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
const { RuntimeTerminalPane } = await import('../src/terminal/runtime-terminal-pane')
const { pause } = await import('./until')
// The pane loads its terminal on first use; loaded here, no test waits for the disk.
await import('../src/terminal/terminal-pane')

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000011',
  workspaceId: '00000000-0000-4000-8000-000000000012',
  runtimeNodeId: '00000000-0000-4000-8000-000000000013',
}
const session = '00000000-0000-4000-8000-000000000014'
const worktree = '00000000-0000-4000-8000-000000000015'
const terminalId = '00000000-0000-4000-8000-000000000016'
const record = (state: TerminalRecord['state']): TerminalRecord => ({
  id: terminalId,
  scope,
  runtimeSessionId: session,
  worktreeId: worktree,
  sidecarId: 'sidecar',
  processRecordId: 'process',
  state,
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
    observedAt: '2026-11-28T00:00:00.000Z',
    value,
  } as DevReply
}

const settle = (ms = 20) => pause(ms)

test('a terminal whose process exited says it ended without a reload', async () => {
  let lists = 0
  let ended: string | undefined
  const runtime = {
    state: () => ({ status: 'ready' }),
    execute: async (command: DevCommand) => {
      if (command.operation === 'dev.terminal.list') {
        lists += 1
        // Running when the pane opens; exited when it reads the record again after the stream
        // closes (the fake has no stream, so it closes at once, as a killed process's does).
        return reply(command, {
          items: [record(lists === 1 ? 'running' : 'exited')],
          observedAt: '2026-11-28T00:00:00.000Z',
        })
      }
      if (command.operation === 'dev.terminal.shellProfiles') return reply(command, { items: [] })
      return {
        ok: false,
        error: { code: 'runtime_node_unavailable', retryable: false, message: command.operation },
      } as unknown as DevReply
    },
  } as unknown as DevRuntimeService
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
        onEnded={(id) => {
          ended = id
        }}
      />
    ),
    container
  )
  const deadline = Date.now() + 2_000
  while (
    container.querySelector('.dev-terminal-pane-status')?.textContent !== 'This terminal has ended.'
  ) {
    if (Date.now() > deadline) break
    await settle()
  }
  expect(ended).toBe(terminalId)
  const status = container.querySelector('.dev-terminal-pane-status')
  expect(status?.textContent).toBe('This terminal has ended.')
  expect(container.textContent ?? '').not.toContain('Reconnecting')
  dispose()
  container.remove()
})

// Dec 2 feedback: a session always keeps a terminal. When the pane can start terminals, an exited
// one is handed to the workspace (a shell in its place, or the pane closed beside other
// terminals) instead of showing the ended screen; when the workspace declines, it says it ended.
for (const accepted of [true, false])
  test(`an exited terminal is handed over for a shell (${accepted ? 'taken' : 'declined'})`, async () => {
    let lists = 0
    let replaced = 0
    const runtime = {
      state: () => ({ status: 'ready' }),
      execute: async (command: DevCommand) => {
        if (command.operation === 'dev.terminal.list') {
          lists += 1
          return reply(command, {
            items: [record(lists === 1 ? 'running' : 'exited')],
            observedAt: '2026-11-28T00:00:00.000Z',
          })
        }
        if (command.operation === 'dev.terminal.shellProfiles') return reply(command, { items: [] })
        return {
          ok: false,
          error: { code: 'runtime_node_unavailable', retryable: false, message: command.operation },
        } as unknown as DevReply
      },
    } as unknown as DevRuntimeService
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
          canManage
          onReplace={() => {
            replaced += 1
            return accepted
          }}
        />
      ),
      container
    )
    const deadline = Date.now() + 2_000
    for (;;) {
      if (replaced > 0 || Date.now() > deadline) break
      await settle()
    }
    await settle(50)
    expect(replaced).toBe(1)
    const status = container.querySelector('.dev-terminal-pane-status')?.textContent
    if (accepted) expect(status).not.toBe('This terminal has ended.')
    else expect(status).toBe('This terminal has ended.')
    expect(container.textContent ?? '').not.toContain('New terminal')
    dispose()
    container.remove()
  })

// Live Dev View 2026-12-04: a pane kept a terminal the host no longer listed (removed, or lost
// when its host restarted). It read "No terminal is selected for this pane." and Retry only listed
// the terminals again, so it stayed that way. A missing terminal is read once more, then handled
// like an exited one: a shell takes the pane, and when the workspace declines, Retry asks again.
test('a terminal the host no longer lists is replaced, and Retry recovers it', async () => {
  let lists = 0
  let replaced = 0
  let accept = false
  const runtime = {
    state: () => ({ status: 'ready' }),
    execute: async (command: DevCommand) => {
      if (command.operation === 'dev.terminal.list') {
        lists += 1
        return reply(command, { items: [], observedAt: '2026-12-04T00:00:00.000Z' })
      }
      if (command.operation === 'dev.terminal.shellProfiles') return reply(command, { items: [] })
      return {
        ok: false,
        error: { code: 'runtime_node_unavailable', retryable: false, message: command.operation },
      } as unknown as DevReply
    },
  } as unknown as DevRuntimeService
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
        canManage
        onReplace={() => {
          replaced += 1
          return accept
        }}
      />
    ),
    container
  )
  const deadline = Date.now() + 3_000
  for (;;) {
    if (replaced > 0 || Date.now() > deadline) break
    await settle()
  }
  await settle(50)
  // Listed twice (the second read rules out a terminal still registering), then handed over.
  expect(lists).toBe(2)
  expect(replaced).toBe(1)
  expect(container.textContent ?? '').toContain('This terminal is no longer running.')
  expect(container.textContent ?? '').not.toContain('No terminal is selected')
  const retry = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === 'Retry terminal'
  )
  expect(retry).toBeDefined()
  accept = true
  retry!.click()
  await settle(50)
  expect(replaced).toBe(2)
  dispose()
  container.remove()
})

// Bug hunt 2026-12-25: the pane below is mounted once per terminal, so attaching again gave it a
// connection it never read. A pane whose terminal restarted (or whose stream closed for good)
// stayed closed until a reload, and typing in it went nowhere.
test('a terminal that restarted is attached again with its new generation', async () => {
  let generation = 1
  const attached: number[] = []
  const runtime = {
    state: () => ({ status: 'ready' }),
    streams: () => ({
      connect: () => {
        throw new Error('no stream in this test')
      },
    }),
    execute: async (command: DevCommand) => {
      if (command.operation === 'dev.terminal.list')
        return reply(command, {
          items: [{ ...record('running'), generation }],
          observedAt: '2026-12-25T00:00:00.000Z',
        })
      if (command.operation === 'dev.terminal.shellProfiles') return reply(command, { items: [] })
      if (command.operation === 'dev.terminal.attach') {
        attached.push((command.body as { expectedGeneration: number }).expectedGeneration)
        // The terminal restarts under the pane's first stream.
        generation = 2
        return {
          ok: false,
          error: { code: 'stale_generation', retryable: false, message: command.operation },
        } as unknown as DevReply
      }
      return {
        ok: false,
        error: { code: 'runtime_node_unavailable', retryable: false, message: command.operation },
      } as unknown as DevReply
    },
  } as unknown as DevRuntimeService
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
  const deadline = Date.now() + 10_000
  while (!attached.includes(2) && Date.now() < deadline) await settle()
  expect(attached.slice(0, 2)).toEqual([1, 2])
  // The pane had the keyboard, so the one that takes its place has it too.
  expect(document.activeElement === container.querySelector('.xterm-helper-textarea')).toBe(true)
  dispose()
  container.remove()
})

// Review 2026-12-25: the pane attaching again by itself is a new pane, and a new pane takes the
// keyboard: someone writing in the chat or a file lost it in the middle of a word.
test('a pane that attaches again by itself leaves the keyboard where it is', async () => {
  let generation = 1
  const attached: number[] = []
  const runtime = {
    state: () => ({ status: 'ready' }),
    streams: () => ({ connect: () => undefined }),
    execute: async (command: DevCommand) => {
      if (command.operation === 'dev.terminal.list')
        return reply(command, {
          items: [{ ...record('running'), generation }],
          observedAt: '2026-12-25T00:00:00.000Z',
        })
      if (command.operation === 'dev.terminal.shellProfiles') return reply(command, { items: [] })
      if (command.operation === 'dev.terminal.attach') {
        attached.push((command.body as { expectedGeneration: number }).expectedGeneration)
        if (generation === 1) composer.focus()
        generation = 2
        return {
          ok: false,
          error: { code: 'stale_generation', retryable: false, message: command.operation },
        } as unknown as DevReply
      }
      return {
        ok: false,
        error: { code: 'runtime_node_unavailable', retryable: false, message: command.operation },
      } as unknown as DevReply
    },
  } as unknown as DevRuntimeService
  const composer = document.createElement('textarea')
  const container = document.createElement('div')
  document.body.append(composer, container)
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
  const deadline = Date.now() + 10_000
  while (!attached.includes(2) && Date.now() < deadline) await settle()
  expect(attached).toContain(2)
  expect(document.activeElement === composer).toBe(true)
  dispose()
  container.remove()
  composer.remove()
})
