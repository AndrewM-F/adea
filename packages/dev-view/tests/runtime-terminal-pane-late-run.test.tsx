// The "1 Pi + 3 terminals" Dev clip (Dec 10): a pane opened by "Launch an agent" reads the host's
// runs once when its terminal appears, which can be before the host binds the harness run to it.
// It used to ask again only when the shell reported a command start, and a shell whose prompt
// hooks swallow that mark (systemd's OSC 3008 PS0 on Arch) never did: the pane stayed a plain
// terminal. The pane now asks again a few times until a run names the program.
import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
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
const { until } = await import('./until')
// The pane loads its terminal on first use; loaded here, no test waits for the disk.
await import('../src/terminal/terminal-pane')

// The pane's re-reads run on a fake clock that `until` moves.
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
  accountId: '00000000-0000-4000-8000-000000000101',
  workspaceId: '00000000-0000-4000-8000-000000000102',
  runtimeNodeId: '00000000-0000-4000-8000-000000000103',
}
// The pane remembers what a terminal ran for as long as the page lives, so a repeat of this file
// uses a session and a terminal of its own.
const session = crypto.randomUUID()
const worktree = '00000000-0000-4000-8000-000000000105'
const terminalId = crypto.randomUUID()
const record: TerminalRecord = {
  id: terminalId,
  scope,
  runtimeSessionId: session,
  worktreeId: worktree,
  sidecarId: 'sidecar',
  processRecordId: 'process-1',
  state: 'running',
  health: 'healthy',
  generation: 1,
  lastSeq: '0',
}

function reply(command: DevCommand, value: unknown): DevReply {
  return {
    schemaVersion: 1,
    operation: command.operation,
    requestId: command.requestId,
    ok: true,
    observedAt: '2026-12-10T00:00:00.000Z',
    value,
  } as DevReply
}

describe('RuntimeTerminalPane naming a harness the host bound late', () => {
  test('a run bound after the first read still names the pane, with no command-start mark', async () => {
    const asked: string[] = []
    let bound = false
    const runtime = {
      state: () => ({ status: 'ready' }),
      execute: async (command: DevCommand) => {
        asked.push(command.operation)
        if (command.operation === 'dev.terminal.list')
          return reply(command, { items: [record], observedAt: '2026-12-10T00:00:00.000Z' })
        if (command.operation === 'dev.terminal.shellProfiles') return reply(command, { items: [] })
        if (command.operation === 'dev.harness.runs') {
          // The host binds the run to the terminal only after the pane's first read.
          const items = bound
            ? [{ id: 'run-1', terminalId, state: 'working', installationId: 'inst-pi' }]
            : []
          bound = true
          return reply(command, { items })
        }
        if (command.operation === 'dev.harness.inventory')
          return reply(command, { items: [{ id: 'inst-pi', family: 'pi', displayName: 'Pi' }] })
        return { ok: false, error: { code: 'unsupported', message: command.operation } } as DevReply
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
    await until(() => asked.includes('dev.harness.runs'), 'the first read of the runs')
    // Nothing named it yet, and no shell mark comes: the pane asks again on its own.
    await until(
      () => asked.includes('dev.harness.inventory'),
      'the read that finds the bound run',
      2_500
    )
    const reads = asked.filter((operation) => operation === 'dev.harness.runs').length
    expect(reads).toBeGreaterThanOrEqual(2)
    dispose()
  })
})
