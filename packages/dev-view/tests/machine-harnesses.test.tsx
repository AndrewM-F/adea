// Settings › Machines › Agents (#332): each machine's harnesses are read and installed through
// that machine's own scope, a reply that lands after a switch never shows under another machine,
// installs on a machine fail and retry on their own, and an unresolvable machine is never
// replaced by this computer. The DOM is registered before Solid loads because its browser build
// decides what it is when imported.
import { afterAll, describe, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

// Outcomes are toasts; record their titles instead of mounting a toaster. The mock keeps every
// real export, and the real module goes back once this file is done.
const TOAST_MODULE = '@adea-ai/ui/components/ui/toast'
const realToastModule = { ...(await import('@adea-ai/ui/components/ui/toast')) }
const toasts: string[] = []
let toastId = 0
const shown = (title: string) => {
  toasts.push(title)
  return ++toastId
}
mock.module(TOAST_MODULE, () => ({
  ...realToastModule,
  toast: {
    ...realToastModule.toast,
    show: (options: { title: string }) => shown(options.title),
    error: shown,
    warning: shown,
    info: shown,
    success: shown,
    dismiss: () => undefined,
  },
}))

const { render } = await import('@solidjs/web')
const { createRoot, Loading } = await import('solid-js')
const { createMachineHarnessesController, MachineHarnessesPanel } = await import('../src/machines')
type DevRuntimeService = import('../src/platform').DevRuntimeService

afterAll(async () => {
  void mock.module(TOAST_MODULE, () => realToastModule)
  await GlobalRegistrator.unregister()
})

const scopeFor = (node: string): Scope => ({
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: node,
})
const LOCAL = scopeFor('00000000-0000-4000-8000-00000000000a')
const REMOTE = scopeFor('00000000-0000-4000-8000-00000000000b')
const VIEWER = scopeFor('00000000-0000-4000-8000-00000000000c')

const settle = async () => {
  for (let index = 0; index < 8; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

const installation = (scope: Scope, family: string, displayName: string, extra = {}) => ({
  id: `${scope.runtimeNodeId}-${family}`,
  scope,
  family,
  displayName,
  version: '1.0.0',
  auth: 'ready',
  health: 'healthy',
  eligibility: { eligible: true, blockers: [] },
  observedAt: '2026-12-06T00:00:00Z',
  generation: 1,
  ...extra,
})

const snapshot = (scope: Scope, items: readonly unknown[]) => ({
  scope,
  items,
  freshness: items.map(() => 'fresh'),
  observedAt: '2026-12-06T00:00:00Z',
})

type Handler = (command: DevCommand) => unknown | Promise<unknown>

/** A runtime whose commands are answered per operation; every command is recorded. */
function fakeRuntime(overrides: Record<string, Handler> = {}) {
  const commands: DevCommand[] = []
  const inventories = new Map<string, readonly unknown[]>([
    [LOCAL.runtimeNodeId, [installation(LOCAL, 'pi', 'Pi')]],
    [
      REMOTE.runtimeNodeId,
      [installation(REMOTE, 'codex', 'Codex', { auth: 'required', version: '0.9.0' })],
    ],
    [VIEWER.runtimeNodeId, []],
  ])
  const handlers: Record<string, Handler> = {
    'dev.peer.list': () => ({
      items: [
        {
          machineId: 'box',
          name: 'box',
          via: 'direct',
          state: 'reachable',
          grant: 'live',
          access: 'full',
          scope: REMOTE,
        },
        {
          machineId: `account:${VIEWER.runtimeNodeId}`,
          name: 'viewer',
          via: 'account',
          state: 'reachable',
          grant: 'live',
          access: 'view',
          scope: VIEWER,
        },
      ],
    }),
    'dev.harness.inventory': (command) =>
      snapshot(command.scope, inventories.get(command.scope.runtimeNodeId) ?? []),
    'dev.harness.updateCheck': (command) => ({
      scope: command.scope,
      gitHosting: [],
      harnessAccounts: [],
      version: 0,
      availableHarnesses: [],
    }),
    'dev.harness.inventoryRefresh': (command) => snapshot(command.scope, []),
    'dev.harness.install': (command) => ({
      scope: command.scope,
      harnessId: (command.body as { harnessId: string }).harnessId,
      state: 'ready',
      observedAt: 'now',
    }),
    ...overrides,
  }
  const runtime = {
    ready: Promise.resolve(),
    state: () => ({ status: 'ready' }),
    preferenceScope: () => LOCAL,
    capabilitySnapshot: async () => ({}),
    execute: async (command: DevCommand): Promise<DevReply> => {
      commands.push(command)
      const handler = handlers[command.operation]
      try {
        const value = handler ? await handler(command) : {}
        return {
          schemaVersion: 1,
          operation: command.operation,
          requestId: command.requestId,
          ok: true,
          value,
          observedAt: 'now',
        } as DevReply
      } catch (error) {
        return {
          schemaVersion: 1,
          operation: command.operation,
          requestId: command.requestId,
          ok: false,
          error: { code: 'invalid_state', retryable: true, message: String(error) },
        } as unknown as DevReply
      }
    },
  } as unknown as DevRuntimeService
  return { runtime, commands, inventories }
}

function controllerFor(runtime: DevRuntimeService) {
  return createRoot((dispose) => ({
    dispose,
    controller: createMachineHarnessesController({ runtime, sleep: async () => undefined }),
  }))
}

const names = (view: {
  inventory?: { host: { entries: readonly { harnessId: string; state: string }[] } }
}) =>
  (view.inventory?.host.entries ?? [])
    .filter((entry) => entry.state !== 'available')
    .map((entry) => `${entry.harnessId}:${entry.state}`)

describe('machine harness inventory', () => {
  test('each host lists its own harnesses, read in its own scope', async () => {
    const { runtime, commands } = fakeRuntime()
    const { controller, dispose } = controllerFor(runtime)
    controller.select('local')
    await settle()
    expect(names(controller.view())).toEqual(['pi:installed'])
    controller.select('direct:box')
    await settle()
    expect(names(controller.view())).toEqual(['codex:auth_required'])
    expect(controller.view().inventory?.guest).toMatchObject({ status: 'not_available' })
    const reads = commands.filter((command) => command.operation === 'dev.harness.inventory')
    expect(reads.map((command) => command.scope.runtimeNodeId)).toEqual([
      LOCAL.runtimeNodeId,
      REMOTE.runtimeNodeId,
    ])
    dispose()
  })

  test('a reply that lands after a switch stays with its own machine', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const { runtime } = fakeRuntime({
      'dev.harness.inventory': async (command) => {
        if (command.scope.runtimeNodeId === REMOTE.runtimeNodeId) await held
        return snapshot(
          command.scope,
          command.scope.runtimeNodeId === REMOTE.runtimeNodeId
            ? [installation(REMOTE, 'codex', 'Codex')]
            : [installation(LOCAL, 'pi', 'Pi')]
        )
      },
    })
    const { controller, dispose } = controllerFor(runtime)
    controller.select('direct:box')
    await settle()
    controller.select('local')
    await settle()
    release()
    await settle()
    expect(controller.selected()).toBe('local')
    expect(names(controller.view())).toEqual(['pi:installed'])
    expect(names(controller.viewFor('direct:box'))).toEqual(['codex:installed'])
    dispose()
  })

  test('an older read of the same machine never overwrites a newer one', async () => {
    let calls = 0
    let releaseFirst!: () => void
    const first = new Promise<void>((resolve) => (releaseFirst = resolve))
    const { runtime } = fakeRuntime({
      'dev.harness.inventory': async (command) => {
        calls += 1
        if (calls === 1) {
          await first
          return snapshot(command.scope, [installation(LOCAL, 'codex', 'Codex')])
        }
        return snapshot(command.scope, [installation(LOCAL, 'pi', 'Pi')])
      },
    })
    const { controller, dispose } = controllerFor(runtime)
    controller.select('local')
    await settle()
    void controller.refresh()
    await settle()
    releaseFirst()
    await settle()
    expect(names(controller.view())).toEqual(['pi:installed'])
    dispose()
  })

  test('a reply from another runtime node is discarded', async () => {
    const { runtime } = fakeRuntime({
      'dev.harness.inventory': () => snapshot(LOCAL, [installation(LOCAL, 'pi', 'Pi')]),
    })
    const { controller, dispose } = controllerFor(runtime)
    controller.select('direct:box')
    await settle()
    expect(controller.view().inventory).toBeUndefined()
    expect(controller.view().readError).toBe('Another machine answered. Try again.')
    dispose()
  })

  test('an install runs on the selected machine; a failure retries there on its own', async () => {
    let attempts = 0
    const { runtime, commands, inventories } = fakeRuntime({
      'dev.harness.install': (command) => {
        attempts += 1
        if (attempts === 1) throw new Error('installer exited')
        inventories.set(REMOTE.runtimeNodeId, [installation(REMOTE, 'pi', 'Pi')])
        return { scope: command.scope, harnessId: 'pi', state: 'ready', observedAt: 'now' }
      },
    })
    const { controller, dispose } = controllerFor(runtime)
    controller.select('direct:box')
    await settle()
    await controller.install('pi')
    expect(controller.installer()?.view('pi')).toMatchObject({ state: 'failed' })
    expect(controller.installer()?.view('pi')?.error).toBe('Pi could not be installed. Try again.')
    // This computer's installer never saw it.
    controller.select('local')
    await settle()
    expect(controller.installer()?.view('pi')).toBeUndefined()
    controller.select('direct:box')
    await settle()
    await controller.install('pi')
    await settle()
    expect(controller.installer()?.view('pi')).toEqual({ state: 'ready' })
    expect(names(controller.view())).toEqual(['pi:installed'])
    const installs = commands.filter((command) => command.operation === 'dev.harness.install')
    expect(installs).toHaveLength(2)
    expect(installs.every((command) => command.scope.runtimeNodeId === REMOTE.runtimeNodeId)).toBe(
      true
    )
    dispose()
  })

  test('the list does not wait for the newest versions, which come from the network', async () => {
    const answer = Promise.withResolvers<unknown>()
    const { runtime } = fakeRuntime({ 'dev.harness.updateCheck': () => answer.promise })
    const { controller, dispose } = controllerFor(runtime)
    controller.select('local')
    await settle()
    expect(names(controller.view())).toEqual(['pi:installed'])
    expect(controller.view().loading).toBe(false)
    const latest = () => controller.view().inventory?.host.entries[0]?.latestVersion
    expect(latest()).toBeUndefined()
    answer.resolve({
      scope: LOCAL,
      availableHarnesses: [{ harnessId: 'pi', displayName: 'Pi', latestVersion: '1.2.0' }],
    })
    await settle()
    expect(latest()).toBe('1.2.0')
    dispose()
  })

  test('installs on two machines progress independently', async () => {
    let releaseRemote!: () => void
    const remoteHeld = new Promise<void>((resolve) => (releaseRemote = resolve))
    const { runtime } = fakeRuntime({
      'dev.harness.install': async (command) => {
        if (command.scope.runtimeNodeId === REMOTE.runtimeNodeId) await remoteHeld
        return { scope: command.scope, harnessId: 'codex', state: 'ready', observedAt: 'now' }
      },
    })
    const { controller, dispose } = controllerFor(runtime)
    controller.select('direct:box')
    await settle()
    const remote = controller.install('codex')
    controller.select('local')
    await settle()
    await controller.install('codex')
    expect(controller.installerFor('local')?.view('codex')).toEqual({ state: 'ready' })
    expect(controller.installerFor('direct:box')?.view('codex')).toEqual({ state: 'installing' })
    releaseRemote()
    await remote
    expect(controller.installerFor('direct:box')?.view('codex')).toEqual({ state: 'ready' })
    dispose()
  })

  test('a machine this computer cannot reach or change is never replaced by this computer', async () => {
    const { runtime, commands } = fakeRuntime()
    const { controller, dispose } = controllerFor(runtime)
    controller.select('direct:gone')
    await settle()
    expect(controller.view().target).toMatchObject({
      kind: 'unavailable',
      reason: 'not_controlled',
    })
    await controller.install('pi')
    await controller.rescan()
    controller.select(`device:${VIEWER.runtimeNodeId}`)
    await settle()
    expect(controller.view().target).toMatchObject({ kind: 'ready', access: 'view' })
    await controller.install('pi')
    expect(controller.view().actionError).toBe('viewer lets this computer view it, not change it.')
    controller.select('ssh:devbox')
    await settle()
    expect(controller.view().target).toMatchObject({ kind: 'unavailable', reason: 'ssh' })
    const writes = commands.filter(
      (command) =>
        command.operation === 'dev.harness.install' ||
        command.operation === 'dev.harness.inventoryRefresh'
    )
    expect(writes).toEqual([])
    dispose()
  })

  test('auth-required: sign-in is offered only on this computer', async () => {
    const { runtime, commands } = fakeRuntime({
      'dev.harness.inventory': (command) =>
        snapshot(command.scope, [
          installation(command.scope, 'claude-code', 'Claude Code', { auth: 'expired' }),
        ]),
    })
    const { controller, dispose } = controllerFor(runtime)
    controller.select('direct:box')
    await settle()
    expect(names(controller.view())).toEqual(['claude-code:auth_required'])
    expect(controller.canSignIn('claude-code')).toBe(false)
    await controller.signIn('claude-code')
    expect(commands.some((command) => command.operation === 'dev.harness.signIn')).toBe(false)
    controller.select('local')
    await settle()
    expect(controller.canSignIn('claude-code')).toBe(true)
    await controller.signIn('claude-code')
    const signIn = commands.find((command) => command.operation === 'dev.harness.signIn')
    expect(signIn?.scope.runtimeNodeId).toBe(LOCAL.runtimeNodeId)
    dispose()
  })

  test('a sign-in abandoned in the browser can be started again, and only the last one counts', async () => {
    const waiting: ((error: Error) => void)[] = []
    const { runtime } = fakeRuntime({
      'dev.harness.inventory': (command) =>
        snapshot(command.scope, [
          installation(command.scope, 'claude-code', 'Claude Code', { auth: 'required' }),
          installation(command.scope, 'codex', 'Codex', { auth: 'required' }),
        ]),
      'dev.harness.signIn': () => new Promise((_resolve, reject) => waiting.push(reject)),
    })
    const { container, dispose } = mount(runtime, 'local')
    await settle()
    const button = (name: string) =>
      container.querySelector<HTMLButtonElement>(`[aria-label="Sign in to ${name}"]`)!
    toasts.length = 0
    button('Claude Code').click()
    await settle()
    expect(button('Claude Code').querySelector('[data-slot="spinner"]')).not.toBeNull()
    expect(button('Codex').disabled).toBe(false)
    button('Codex').click()
    await settle()
    expect(waiting).toHaveLength(2)
    // The host ends the first one; that says nothing about the sign-in the person is in now.
    waiting[0]!(new Error('another sign-in was started'))
    await settle()
    expect(toasts).toEqual([])
    expect(button('Codex').querySelector('[data-slot="spinner"]')).not.toBeNull()
    dispose()
  })

  test('rescan runs discovery on the selected machine', async () => {
    const { runtime, commands } = fakeRuntime()
    const { controller, dispose } = controllerFor(runtime)
    controller.select('direct:box')
    await settle()
    await controller.rescan()
    const scans = commands.filter((command) => command.operation === 'dev.harness.inventoryRefresh')
    expect(scans.map((command) => command.scope.runtimeNodeId)).toEqual([REMOTE.runtimeNodeId])
    dispose()
  })
})

function mount(runtime: DevRuntimeService | undefined, machineId: 'local' | 'direct:box') {
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(
    () => (
      <Loading fallback={<p>Loading</p>}>
        <MachineHarnessesPanel machineId={machineId} runtime={runtime} />
      </Loading>
    ),
    container
  )
  return { container, dispose: () => (dispose(), container.remove()) }
}

describe('MachineHarnessesPanel', () => {
  test('shows the machine’s harnesses, what it can install and that sandboxes are separate', async () => {
    const { runtime } = fakeRuntime()
    const { container, dispose } = mount(runtime, 'direct:box')
    await settle()
    const installed = container.querySelector('[aria-label="Installed"]')
    expect(installed?.textContent).toContain('Codex')
    expect(container.querySelector('[data-harness-state="auth_required"]')?.textContent).toContain(
      'Sign in on that machine'
    )
    expect(container.querySelector('[aria-label="Install Claude Code"]')).not.toBeNull()
    expect(container.querySelector('[data-guest-inventory="not_available"]')).not.toBeNull()
    dispose()
  })

  test('an install failure is a toast, so the list never moves', async () => {
    const { runtime } = fakeRuntime({
      'dev.harness.install': () => {
        throw new Error('installer exited')
      },
    })
    const { container, dispose } = mount(runtime, 'direct:box')
    await settle()
    const install = container.querySelector<HTMLButtonElement>(
      '[aria-label="Install Claude Code"]'
    )!
    install.focus()
    install.click()
    // It is disabled while it installs. A browser takes focus off it then; happy-dom does not.
    install.blur()
    await settle()
    await new Promise((resolve) => requestAnimationFrame(resolve))
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Try again: Claude Code')
    expect(toasts.join('\n')).toContain('Claude Code could not be installed.')
    expect(container.querySelector('[role="alert"]')).toBeNull()
    dispose()
  })

  test('an install failure is told once, not again each time the list is read', async () => {
    toasts.length = 0
    const { runtime } = fakeRuntime({
      'dev.harness.install': () => {
        throw new Error('installer exited')
      },
    })
    const { container, dispose } = mount(runtime, 'direct:box')
    await settle()
    // Once it failed, the button and its name say Try again.
    const install = (action: string) =>
      container.querySelector<HTMLButtonElement>(`[aria-label="${action} Claude Code"]`)!
    const button = install('Install')
    button.click()
    await settle()
    expect(toasts).toHaveLength(1)
    ;[...container.querySelectorAll('button')]
      .find((candidate) => candidate.textContent === 'Rescan')!
      .click()
    await settle()
    expect(toasts).toHaveLength(1)
    // The row is the same one, so a keyboard focus on it survives the read.
    expect(install('Try again:')).toBe(button)
    dispose()
  })

  test('an install found on disk but never run reads Not checked yet, then Checking, never Unhealthy', async () => {
    // Startup discovery does not run CLIs: such an install has the placeholder health `degraded`
    // and no version until a rescan (omarchy device run, Dec 18).
    let finishScan: (() => void) | undefined
    const { runtime } = fakeRuntime({
      'dev.harness.inventory': (command) =>
        snapshot(command.scope, [
          installation(command.scope, 'pi', 'Pi', { version: undefined, health: 'degraded' }),
        ]),
      'dev.harness.inventoryRefresh': (command) =>
        new Promise((resolve) => {
          finishScan = () => resolve(snapshot(command.scope, []))
        }),
    })
    const { container, dispose } = mount(runtime, 'local')
    await settle()
    const row = () => container.querySelector('[data-harness-id="pi"]')
    expect(row()?.textContent).not.toContain('Unhealthy')
    expect(row()?.querySelector('[data-harness-unchecked]')?.textContent).toContain(
      'Not checked yet'
    )
    const rescan = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Rescan'
    )
    rescan!.click()
    await settle()
    expect(row()?.querySelector('[role="status"][aria-label="Checking Pi"]')).not.toBeNull()
    expect(row()?.textContent).not.toContain('Unhealthy')
    expect(container.querySelector('[role="alert"]')).toBeNull()
    finishScan?.()
    await settle()
    dispose()
  })

  test('a machine with no harness still works as a plain shell', async () => {
    const { runtime } = fakeRuntime({
      'dev.harness.inventory': (command) => snapshot(command.scope, []),
    })
    const { container, dispose } = mount(runtime, 'local')
    await settle()
    expect(container.textContent).toContain('No harness installed. A plain shell still works.')
    dispose()
  })

  test('without the runtime it says so instead of showing dead controls', async () => {
    const { container, dispose } = mount(undefined, 'local')
    await settle()
    expect(container.textContent).toContain('Agents need the local runtime.')
    expect(container.querySelector('button')).toBeNull()
    dispose()
  })
})
