// The machine the Machines pages are about ("Settings for ..."): what the band and its toast say
// while the machines are still being read, when they cannot be read, and when a machine is gone.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { DevCommand } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { selectMachineSettingsTarget } = await import('@adea-ai/dev-view/machine-settings-target')
const { Toaster } = await import('@adea-ai/ui/components/ui/toast')
const { MachineSettings } = await import('../../src/machine-settings')
const { promisesSettled, until } = await import('./until')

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

/** Octy's page for `target`, over a runtime that answers each list with what `answer` returns. */
function mount(
  target: 'ssh:box',
  answer: (command: DevCommand) => Promise<unknown>,
  options: Readonly<{
    connected?: Promise<void>
    section?: 'machine-octy' | 'machine-execution'
  }> = {}
) {
  let ready = options.connected === undefined
  const connected = options.connected?.then(() => {
    ready = true
  })
  const runtime = {
    ready: connected,
    state: () => ({ status: ready ? 'ready' : 'connecting' }),
    preferenceScope: () => ({
      accountId: '00000000-0000-4000-8000-000000000001',
      workspaceId: '00000000-0000-4000-8000-000000000002',
      runtimeNodeId: '00000000-0000-4000-8000-000000000003',
    }),
    async execute(command: DevCommand) {
      const base = { schemaVersion: 1, operation: command.operation, requestId: '' }
      try {
        return { ...base, ok: true, value: await answer(command) }
      } catch {
        return {
          ...base,
          ok: false,
          error: { code: 'unavailable', message: 'not up yet', retryable: true },
        }
      }
    },
  } as never
  selectMachineSettingsTarget(target)
  flush()
  const host = document.createElement('div')
  document.body.append(host)
  disposers.push(
    render(
      () => (
        <>
          <Toaster />
          <MachineSettings
            section={options.section ?? 'machine-octy'}
            runtime={runtime}
            local={{
              read: async () => ({ executionMode: 'local', worktrees: 'auto' }),
              write: async () => true,
            }}
            localExecutionMode="local"
            onSelectSection={() => undefined}
          />
        </>
      ),
      host
    )
  )
  const band = () => host.querySelector('[data-slot="settings-machine-target"]')!.textContent
  return { band }
}

/** The Local choice of the machine's default mode. */
const local = () =>
  [
    ...document.body.querySelectorAll<HTMLElement>(
      '[aria-label="Default execution mode"] button, [aria-label="Default execution mode"] input'
    ),
  ].find((item) => (item.closest('label') ?? item).textContent?.includes('Local'))

const box = { name: 'box', hostname: 'box.lan', state: 'connected' }

test('a machine is neither This computer nor gone while the machines are being read', async () => {
  const listed = Promise.withResolvers<void>()
  const { band } = mount('ssh:box', async ({ operation }) => {
    await listed.promise
    return { items: operation === 'dev.machine.list' ? [box] : [] }
  })
  await promisesSettled()
  expect(band()).not.toContain('This computer')
  expect(document.body.textContent).not.toContain('no longer listed')
  listed.resolve()
  await until(() => band()!.includes('Settings for box'), 'the machine')
  expect(document.body.textContent).not.toContain('no longer listed')
})

test('machines that cannot be read are not reported as gone', async () => {
  const { band } = mount('ssh:box', async ({ operation }) => {
    if (operation === 'dev.machine.list') throw new Error('not up yet')
    return { items: [] }
  })
  await until(() => band()!.includes("Couldn't read your machines"), 'the reason')
  expect(document.body.textContent).not.toContain('no longer listed')
})

test('a removed machine is reported as gone', async () => {
  const { band } = mount('ssh:box', async () => ({ items: [] }))
  await until(() => band()!.includes('That machine is no longer listed'), 'the notice')
})

test('a page opened while this computer connects names the machine once it has', async () => {
  const connected = Promise.withResolvers<void>()
  const { band } = mount(
    'ssh:box',
    async ({ operation }) => ({ items: operation === 'dev.machine.list' ? [box] : [] }),
    { connected: connected.promise }
  )
  await promisesSettled()
  expect(document.body.textContent).not.toContain('no longer listed')
  connected.resolve()
  await until(() => band()!.includes('Settings for box'), 'the machine')
  expect(document.body.textContent).not.toContain('need ADEA Desktop')
})

test('a list that cannot be read again after a save keeps the machine', async () => {
  let saved = false
  let failedReads = 0
  const { band } = mount(
    'ssh:box',
    async ({ operation }) => {
      if (operation === 'dev.machine.describe') {
        saved = true
        return {}
      }
      if (operation !== 'dev.machine.list') return { items: [] }
      if (saved) {
        failedReads += 1
        throw new Error('gone for a moment')
      }
      return { items: [{ ...box, executionMode: 'worktree' }] }
    },
    { section: 'machine-execution' }
  )
  await until(() => band()!.includes('Settings for box'), 'the machine')
  await until(() => local() !== undefined, 'the modes')
  local()!.click()
  await until(() => failedReads > 0, 'the list read again')
  await promisesSettled()
  expect(band()).toContain('Settings for box')
})
