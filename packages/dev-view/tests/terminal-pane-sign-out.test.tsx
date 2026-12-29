// Signing out of ADEA (Dev) with a terminal open left "Your workspace, ready when you are." with no
// button. Removing the workspace removes its terminal pane, whose cleanup clears what it reported
// (title, command, foreground process, shell). Solid's development build refused those writes and
// threw them out of the flush, which ended the sign-out half way. The package's tests run on Solid's
// production build, which allows them, so this file runs itself again on the development build.
import { afterAll, expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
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
const { DEV, Show, createSignal, flush } = await import('solid-js')
const { RuntimeTerminalPane } = await import('../src/terminal/runtime-terminal-pane')
const agents = await import('../src/terminal/running-agents')
const { reportTerminalShell, terminalShellName } = await import('../src/terminal/terminal-shells')
const { tuiBridge } = await import('../src/terminal/tui-bridge')
const { until } = await import('./until')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000101',
  workspaceId: '00000000-0000-4000-8000-000000000102',
  runtimeNodeId: '00000000-0000-4000-8000-000000000103',
}
const session = '00000000-0000-4000-8000-000000000104'
const root = '00000000-0000-4000-8000-000000000105'
const shellId = '00000000-0000-4000-8000-000000000106'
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

function fakeRuntime(): DevRuntimeService {
  return {
    state: () => ({ status: 'ready' }),
    execute: async (command: DevCommand) => {
      if (command.operation === 'dev.terminal.list') {
        return reply(command, {
          items: [record(shellId)],
          observedAt: '2026-12-07T00:00:00.000Z',
        })
      }
      if (command.operation === 'dev.terminal.shellProfiles') return reply(command, { items: [] })
      return { ok: false, error: { code: 'unsupported', message: command.operation } } as DevReply
    },
  } as unknown as DevRuntimeService
}

// Only the test for the build at hand is registered: a skipped one stops a release.
if (DEV)
  test('a terminal pane removed with its workspace clears its reports without throwing', async () => {
    const runtime = fakeRuntime()
    const [signedIn, setSignedIn] = createSignal(true)
    const container = document.createElement('div')
    document.body.appendChild(container)
    const dispose = render(
      () => (
        <Show when={signedIn()}>
          <RuntimeTerminalPane
            runtime={runtime}
            scope={scope}
            runtimeSessionId={session}
            worktreeId={root}
            terminalId={shellId}
            capabilityStatus="ready"
            canAttach
            canInput
          />
        </Show>
      ),
      container
    )
    await until(() => tuiBridge(shellId) !== undefined, 'the terminal on show')
    agents.reportTerminalTitle(shellId, 'cleanup-my-omarchy-machine')
    agents.reportTerminalCommand(shellId, 'agy')
    agents.reportTerminalForeground(shellId, 'agy')
    reportTerminalShell(shellId, 'bash')
    flush()

    // As the desktop entry does on sign-out: the view comes down in one synchronous flush.
    setSignedIn(false)
    expect(() => flush()).not.toThrow()

    expect({
      command: agents.runningTerminalCommand(shellId),
      foreground: agents.runningTerminalForeground(shellId),
      shell: terminalShellName(shellId),
    }).toEqual({ command: undefined, foreground: undefined, shell: undefined })
    dispose()
    container.remove()
  })
else
  test('signing out with a terminal open passes on Solid’s development build', async () => {
    const child = Bun.spawn(
      [
        process.execPath,
        'test',
        '--conditions=browser',
        '--conditions=development',
        '--preload',
        '@adea-ai/ui/testing/solid-transform',
        fileURLToPath(import.meta.url),
      ],
      { cwd: fileURLToPath(new URL('..', import.meta.url)), stdout: 'pipe', stderr: 'pipe' }
    )
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect(code, stdout + stderr).toBe(0)
    expect(stderr).toContain('1 pass')
  }, 30_000)
