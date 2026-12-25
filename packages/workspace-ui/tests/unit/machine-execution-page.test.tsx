// Settings › Machines › Execution and Permissions over a fake runtime: what the page shows for a
// machine is what that machine answered, a failed read is never an empty list, and a saved default
// stays the one shown.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { DevCommand } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { selectMachineSettingsTarget } = await import('@adea-ai/dev-view/machine-settings-target')
const { Toaster } = await import('@adea-ai/ui/components/ui/toast')
const { MachineSettings } = await import('../../src/machine-settings')

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  selectMachineSettingsTarget('local')
  document.body.innerHTML = ''
  flush()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let turn = 0; turn < 8; turn++) {
    flush()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

type Answer = (command: DevCommand) => unknown
/** A ready runtime: each operation answers its value, or refuses by throwing. */
function runtime(answers: Record<string, Answer>) {
  const sent: DevCommand[] = []
  return {
    sent,
    service: {
      state: () => ({ status: 'ready' }),
      preferenceScope: () => ({
        accountId: '00000000-0000-4000-8000-000000000001',
        workspaceId: '00000000-0000-4000-8000-000000000002',
        runtimeNodeId: '00000000-0000-4000-8000-000000000003',
      }),
      async execute(command: DevCommand) {
        sent.push(command)
        const base = { schemaVersion: 1, operation: command.operation, requestId: '' }
        try {
          const value = answers[command.operation]?.(command) ?? { items: [] }
          return { ...base, ok: true, value }
        } catch (error) {
          return {
            ...base,
            ok: false,
            error: { code: 'unavailable', message: (error as Error).message, retryable: true },
          }
        }
      },
    } as never,
  }
}

async function mount(
  section: 'machine-execution' | 'machine-permissions',
  service: never,
  names?: ReadonlyMap<string, string>,
  mode: 'local' | 'worktree' = 'worktree'
) {
  const host = document.createElement('div')
  document.body.append(host)
  disposers.push(
    render(
      () => (
        <>
          <Toaster />
          <MachineSettings
            section={section}
            runtime={service}
            local={{
              read: async () => ({ executionMode: mode, worktrees: 'auto' }),
              write: async () => true,
            }}
            localExecutionMode={mode}
            projectNames={names}
            onSelectSection={() => undefined}
          />
        </>
      ),
      host
    )
  )
  await settle()
  return host
}

const box = { name: 'box', state: 'connected' }
const pressed = (host: HTMLElement) =>
  host.querySelector('[aria-label="Default execution mode"] [aria-pressed="true"]')?.textContent

// The page read the default back from the machine list it had before the save, so the mode just
// left stayed selected.
test("another machine's new default stays shown after it is saved", async () => {
  let executionMode = 'worktree'
  const { service } = runtime({
    'dev.machine.list': () => ({ items: [{ ...box, executionMode }] }),
    'dev.machine.describe': (command) => {
      executionMode = (command.body as { executionMode: string }).executionMode
      return {}
    },
  })
  selectMachineSettingsTarget('ssh:box')
  const host = await mount('machine-execution', service)
  expect(pressed(host)).toBe('Worktree')
  host.querySelector<HTMLButtonElement>('[aria-label="Default execution mode"] button')!.click()
  await settle()
  expect(executionMode).toBe('local')
  expect(pressed(host)).toBe('Local')
})

const refuse = () => {
  throw new Error('The runtime is restarting.')
}
const text = () => document.body.textContent ?? ''

// ADEA does not run on a machine added over SSH, so it has no prerequisites to answer for: the
// page asked anyway, raised the refusal as an error and left an empty Readiness section.
test('an SSH machine shows its default without a readiness check or an error', async () => {
  const { service, sent } = runtime({
    'dev.machine.list': () => ({ items: [{ ...box, executionMode: 'worktree' }] }),
  })
  selectMachineSettingsTarget('ssh:box')
  const host = await mount('machine-execution', service)
  expect(pressed(host)).toBe('Worktree')
  expect(host.querySelector('[data-slot="machine-readiness"]')).toBeNull()
  expect(text()).not.toContain('managed once ADEA runs there')
  expect(sent.map((command) => command.operation)).not.toContain('dev.prerequisites.status')
})

// GitButler does not run on Windows, and Local on another machine is plain git there.
test('Local names GitButler only on a computer that can run it', async () => {
  const gitbutler = (state: unknown) =>
    runtime({
      'dev.gitbutler.status': () => ({
        gitbutler: state,
        testedVersion: '0.23.2',
        downloadMb: 36,
        install: { state: 'idle' },
        worktrees: true,
        worktreesLocked: false,
        consent: 'pending',
        sessionBranches: [],
      }),
    }).service
  const missing = await mount(
    'machine-execution',
    gitbutler({ state: 'missing' }),
    undefined,
    'local'
  )
  expect(missing.textContent).toContain('Best with GitButler.')
  expect(missing.textContent).toContain('Open Source control')
  const windows = await mount(
    'machine-execution',
    gitbutler({ state: 'unavailable', reason: 'unsupported_platform' }),
    undefined,
    'local'
  )
  expect(windows.textContent).toContain('Works in the project folder.')
  expect(windows.textContent).not.toContain('GitButler')
  selectMachineSettingsTarget('ssh:box')
  const ssh = await mount(
    'machine-execution',
    runtime({ 'dev.machine.list': () => ({ items: [box] }) }).service
  )
  expect(ssh.textContent).toContain('Works in the project folder.')
  expect(ssh.textContent).not.toContain('GitButler')
})

test('projects that could not be read are not shown as none', async () => {
  const { service } = runtime({ 'dev.project.list': refuse })
  await mount('machine-execution', service, new Map([['p1', 'Site']]))
  expect(text()).toContain('The runtime is restarting.')
  expect(text()).not.toContain('No projects on this computer yet.')
})

test('a refused project mode keeps the projects listed when they cannot be read again', async () => {
  let reads = 0
  const { service } = runtime({
    'dev.project.list': () =>
      reads++ === 0
        ? { items: [{ id: 'p1', version: 1, lifecycle: 'active', executionMode: null }] }
        : refuse(),
    'dev.project.update': refuse,
  })
  const host = await mount('machine-execution', service, new Map([['p1', 'Site']]))
  const modes = host.querySelector('[aria-label="Execution mode for Site"]')!
  modes.querySelectorAll<HTMLButtonElement>('button')[1]!.click()
  await settle()
  expect(reads).toBe(2)
  expect(host.querySelector('[data-project-override="p1"]')).not.toBeNull()
})

test('approved folders that could not be read are not shown as none', async () => {
  const { service } = runtime({
    'dev.machine.list': () => ({ items: [box] }),
    'dev.machine.roots': refuse,
  })
  selectMachineSettingsTarget('ssh:box')
  await mount('machine-permissions', service)
  expect(text()).toContain('The runtime is restarting.')
  expect(text()).not.toContain('No approved folders yet.')
})
