// Setting Adea up on an SSH machine: the two choices make the steps, each step shows its state,
// a failure toasts its own words and offers Retry, Adea Connect waits for the pasted return link, and the
// Add machine picker offers Set up Adea for an SSH machine just added. The DOM is registered
// before Solid loads because its browser build decides what it is when imported.
import { afterAll, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { MachineAdeaStep } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

// Outcomes are toasts; record their titles instead of mounting a toaster. Bun's module mocks last
// for the whole process, so the mock keeps every real export and the real module goes back once
// this file is done. The exports are copied before the mock goes in, because mocking patches the
// live module namespace in place.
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
afterAll(() => {
  void mock.module(TOAST_MODULE, () => realToastModule)
})

const { render } = await import('@solidjs/web')
const { createRoot, createSignal } = await import('solid-js')
const { adeaSetupPlan, adeaSetupRows, createAdeaSetup, isAdeaReturnLink } =
  await import('../src/machines/adea-setup')
const { AdeaSetupDialog } = await import('../src/machines/adea-setup-dialog')
const { AddMachinePicker } = await import('../src/machines/add-machine-picker')
const { adeaServiceLine } = await import('../src/machines/ssh-adea-section')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 8; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

const LINK = 'adea://auth/callback?code=c&nonce=n&state=s'
const AUTHORIZE = 'https://adea.dev/api/auth/desktop/authorize?state=s'

test('each choice makes its own steps', () => {
  expect(adeaSetupPlan({ install: 'server', connect: 'account' })).toEqual([
    'check',
    'install',
    'signIn',
    'signInFinish',
    'service',
  ])
  expect(adeaSetupPlan({ install: 'server', connect: 'direct' })).toEqual([
    'check',
    'install',
    'service',
    'pair',
  ])
  expect(adeaSetupPlan({ install: 'desktop', connect: 'account' })).toEqual(['check', 'install'])
  expect(adeaSetupRows({ install: 'server', connect: 'account' })).toEqual([
    'check',
    'install',
    'signIn',
    'service',
  ])
  expect(isAdeaReturnLink(` ${LINK} `)).toBe(true)
  expect(isAdeaReturnLink('https://adea.dev')).toBe(false)
})

test('a failed step stops the run; Retry starts again at that step', async () => {
  const bodies: Record<string, unknown>[] = []
  let failInstall = true
  await createRoot(async (dispose) => {
    const setup = createAdeaSetup({
      machine: 'box',
      run: async (body) => {
        bodies.push(body)
        if (body.step === 'install' && failInstall) {
          failInstall = false
          throw { ok: false, error: { message: 'curl: (6) Could not resolve host' } }
        }
        if (body.step === 'signIn')
          return { machine: 'box', step: 'signIn', authorizeUrl: AUTHORIZE } as MachineAdeaStep
        if (body.step === 'service')
          return {
            machine: 'box',
            step: 'service',
            note: 'Approve box in Your machines when it asks.',
          }
        return { machine: 'box', step: body.step } as MachineAdeaStep
      },
    })
    await setup.start()
    expect(setup.phase()).toBe('failed')
    expect(setup.error()).toBe('curl: (6) Could not resolve host')
    expect(setup.rowState('check')).toBe('done')
    expect(setup.rowState('install')).toBe('failed')
    expect(setup.rowState('signIn')).toBe('waiting')
    await setup.retry()
    expect(setup.phase()).toBe('signIn')
    expect(setup.authorizeUrl()).toBe(AUTHORIZE)
    expect(setup.rowState('signIn')).toBe('running')
    // Anything but the return link is not sent.
    expect(setup.finishSignIn('hello')).toBe(false)
    await setup.finishSignIn(LINK)
    expect(setup.phase()).toBe('done')
    expect(setup.notes()).toEqual(['Approve box in Your machines when it asks.'])
    dispose()
  })
  expect(bodies.map((body) => body.step)).toEqual([
    'check',
    'install',
    'install',
    'signIn',
    'signInFinish',
    'service',
  ])
  expect(bodies[1]).toEqual({ machine: 'box', step: 'install', install: 'server' })
  expect(bodies[4]).toEqual({ machine: 'box', step: 'signInFinish', returnLink: LINK })
  expect(bodies[5]).toEqual({ machine: 'box', step: 'service', connect: 'account' })
})

test('a failed sign-in finish starts the sign-in again on Retry', async () => {
  const steps: unknown[] = []
  await createRoot(async (dispose) => {
    let finishFails = true
    const setup = createAdeaSetup({
      machine: 'box',
      initial: { install: 'server', connect: 'account' },
      run: async (body) => {
        steps.push(body.step)
        if (body.step === 'signInFinish' && finishFails) {
          finishFails = false
          throw { error: { message: 'sign-in failed: Desktop authorization expired' } }
        }
        return {
          machine: 'box',
          step: body.step,
          ...(body.step === 'signIn' ? { authorizeUrl: AUTHORIZE } : {}),
        } as MachineAdeaStep
      },
    })
    await setup.start()
    await setup.finishSignIn(LINK)
    expect(setup.rowState('signIn')).toBe('failed')
    await setup.retry()
    expect(setup.phase()).toBe('signIn')
    dispose()
  })
  expect(steps).toEqual(['check', 'install', 'signIn', 'signInFinish', 'signIn'])
})

test('the dialog: two choices, then the steps with their state and the error with Retry', async () => {
  const container = document.createElement('div')
  document.body.append(container)
  const bodies: Record<string, unknown>[] = []
  const dispose = render(
    () => (
      <AdeaSetupDialog
        machine="box"
        title="Build box"
        run={async (body) => {
          bodies.push(body)
          if (body.step === 'pair') throw { error: { message: 'adea pair did not give a code' } }
          return { machine: 'box', step: body.step } as MachineAdeaStep
        }}
        onClose={() => {}}
      />
    ),
    container
  )
  await settle()
  const dialog = document.body.querySelector('[data-adea-setup="box"]')!
  expect(dialog.textContent).toContain('Set up ADEA on Build box')
  const radios = () => [...dialog.querySelectorAll<HTMLInputElement>('input[type="radio"]')]
  expect(radios().map((radio) => radio.value)).toEqual(['server', 'desktop', 'account', 'direct'])
  expect(
    [...dialog.querySelectorAll('button[aria-label^="About "]')].map((b) =>
      b.getAttribute('aria-label')
    )
  ).toEqual(['About Set up ADEA', 'About Install', 'About Connect'])
  ;[...dialog.querySelectorAll<HTMLElement>('[role="radio"]')]
    .find((item) =>
      (item.closest('[data-slot="radio-group-item"]') ?? item.parentElement)?.textContent?.includes(
        'Direct pair'
      )
    )!
    .click()
  await settle()
  const setUp = [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Set up')!
  setUp.focus()
  setUp.click()
  await settle()
  await new Promise((resolve) => requestAnimationFrame(resolve))
  // Set up is gone, so the keyboard is on what comes next.
  expect(document.activeElement?.textContent).toBe('Retry')
  const rows = [...dialog.querySelectorAll('[data-adea-setup-row]')].map((row) => row.textContent)
  expect(rows).toEqual([
    'Connect over SSHDone',
    'Install ADEA ServerDone',
    'Start as a serviceDone',
    'Pair directlyFailed',
  ])
  // The failure's own words are a toast; the dialog keeps its rows and Retry in place.
  expect(toasts).toContain('adea pair did not give a code')
  expect(dialog.textContent).not.toContain('adea pair did not give a code')
  expect([...dialog.querySelectorAll('button')].some((b) => b.textContent === 'Retry')).toBe(true)
  expect(bodies.find((body) => body.step === 'service')).toEqual({
    machine: 'box',
    step: 'service',
    connect: 'direct',
    install: 'server',
  })
  dispose()
  container.remove()
})

test('signing in takes focus when its turn comes, and each step is said as it starts', async () => {
  const container = document.createElement('div')
  document.body.append(container)
  let installed: (() => void) | undefined
  const dispose = render(
    () => (
      <AdeaSetupDialog
        machine="box"
        title="Build box"
        run={async (body) => {
          if (body.step === 'install') await new Promise<void>((resolve) => (installed = resolve))
          return {
            machine: 'box',
            step: body.step,
            ...(body.step === 'signIn' ? { authorizeUrl: AUTHORIZE } : {}),
          } as MachineAdeaStep
        }}
        onClose={() => {}}
      />
    ),
    container
  )
  await settle()
  const dialog = document.body.querySelector('[data-adea-setup="box"]')!
  const said = () =>
    [...dialog.querySelectorAll('[role="status"]')].map((element) => element.textContent)
  const setUp = [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Set up')!
  setUp.focus()
  setUp.click()
  await settle()
  expect(said()).toContain('Install ADEA Server')
  installed!()
  await settle()
  await new Promise((resolve) => requestAnimationFrame(resolve))
  expect(said()).toContain('Sign in with ADEA Connect')
  expect(document.activeElement?.textContent).toBe('Open sign-in page')
  dispose()
  container.remove()
})

test('the picker offers Set up Adea for an SSH machine just added there', async () => {
  const container = document.createElement('div')
  document.body.append(container)
  const [taken, setTaken] = createSignal<readonly string[]>(['old'])
  const setUp: string[] = []
  const dispose = render(
    () => (
      <AddMachinePicker
        configHosts={[]}
        taken={taken()}
        busy={false}
        progress={() => undefined}
        inProgress={false}
        canPair
        onStartAdd={() => {}}
        onAddAll={() => {}}
        onPair={() => {}}
        onShowPaired={() => {}}
        onSetUpAdea={(machine) => setUp.push(machine)}
        initialMethod="ssh"
      />
    ),
    container
  )
  await settle()
  expect(container.querySelector('[data-ssh-just-added]')).toBeNull()
  setTaken(['old', 'build'])
  await settle()
  expect(container.querySelector('[data-ssh-just-added]')?.textContent).toContain('build added')
  ;[...container.querySelectorAll('button')].find((b) => b.textContent === 'Set up ADEA')!.click()
  expect(setUp).toEqual(['build'])
  dispose()
  container.remove()
})

test('the service line says whether Adea runs there, and which version', () => {
  expect(adeaServiceLine(undefined)).toBe('Checking…')
  expect(
    adeaServiceLine({
      machine: 'box',
      action: 'status',
      installed: true,
      running: true,
      version: '0.158.0',
    })
  ).toBe('Running · v0.158.0')
  expect(
    adeaServiceLine({ machine: 'box', action: 'status', installed: true, running: false })
  ).toBe('Stopped')
  expect(
    adeaServiceLine({ machine: 'box', action: 'status', installed: false, running: false })
  ).toBe('Not installed')
})

test('a connected SSH machine whose Adea is stopped offers Start, run over SSH', async () => {
  const { SshMachineAdeaSettings } = await import('../src/machines/machines-settings')
  const scope = {
    accountId: '00000000-0000-4000-8000-000000000001',
    workspaceId: '00000000-0000-4000-8000-000000000002',
    runtimeNodeId: '00000000-0000-4000-8000-000000000003',
  }
  const actions: unknown[] = []
  let running = false
  const runtime = {
    ready: Promise.resolve(),
    state: () => ({ status: 'ready' }),
    preferenceScope: () => scope,
    execute: async (command: { operation: string; body: Record<string, unknown> }) => {
      actions.push(command.body.action)
      if (command.body.action === 'start') running = true
      return {
        schemaVersion: 1,
        operation: command.operation,
        requestId: '00000000-0000-4000-8000-000000000009',
        ok: true,
        value: {
          machine: 'box',
          action: command.body.action,
          installed: true,
          running,
          version: '0.158.0',
        },
        observedAt: '2026-12-12T00:00:00.000Z',
      }
    },
  }
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(
    () => (
      <SshMachineAdeaSettings
        runtime={runtime as never}
        machine="box"
        title="Build box"
        connected
      />
    ),
    container
  )
  await settle()
  const section = container.querySelector('[data-ssh-adea="box"]')!
  expect(section.textContent).toContain('Stopped · v0.158.0')
  const buttons = () => [...section.querySelectorAll('button')].map((b) => b.textContent)
  expect(buttons()).toEqual(['', 'Start', 'Update', 'Logs'])
  const start = [...section.querySelectorAll('button')].find((b) => b.textContent === 'Start')!
  start.focus()
  start.click()
  // A browser takes focus from a control once it is disabled.
  start.blur()
  await settle()
  await new Promise((resolve) => setTimeout(resolve, 40))
  expect(actions).toEqual(['status', 'start'])
  // Start is gone; the keyboard goes on with Restart, and the new state is said.
  expect(document.activeElement?.textContent).toBe('Restart')
  expect(section.querySelector('[role="status"]')?.textContent).toBe('ADEA: Running · v0.158.0')
  expect(section.textContent).toContain('Running · v0.158.0')
  expect(buttons()).toEqual(['', 'Restart', 'Stop', 'Update', 'Logs'])
  dispose()
  container.remove()
})

test('Adea on an SSH machine that does not answer says so, and is asked again', async () => {
  const { SshMachineAdeaSettings } = await import('../src/machines/machines-settings')
  let reachable = false
  const runtime = {
    ready: Promise.resolve(),
    state: () => ({ status: 'ready' }),
    preferenceScope: () => ({ accountId: 'a', workspaceId: 'w', runtimeNodeId: 'n' }),
    execute: async (command: { operation: string }) => ({
      schemaVersion: 1,
      operation: command.operation,
      requestId: '',
      ...(reachable
        ? { ok: true, value: { machine: 'box', action: 'status', installed: true, running: true } }
        : {
            ok: false,
            error: {
              code: 'remote_unavailable',
              retryable: true,
              message: "box can't be reached.",
            },
          }),
    }),
  }
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(
    () => <SshMachineAdeaSettings runtime={runtime as never} machine="box" title="box" connected />,
    container
  )
  try {
    await settle()
    expect(container.textContent).not.toContain('Checking')
    expect(container.textContent).toContain("Couldn't check")
    reachable = true
    ;[...container.querySelectorAll('button')].find((b) => b.textContent === 'Retry')!.click()
    await settle()
    expect(container.textContent).toContain('Running')
  } finally {
    dispose()
    container.remove()
  }
})

test('an SSH machine without Adea offers Set up, which opens the dialog', async () => {
  const { SshMachineAdeaSettings } = await import('../src/machines/machines-settings')
  const runtime = {
    ready: Promise.resolve(),
    state: () => ({ status: 'ready' }),
    preferenceScope: () => ({ accountId: 'a', workspaceId: 'w', runtimeNodeId: 'n' }),
    execute: async () => {
      throw new Error('nothing runs until Set up')
    },
  }
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(
    () => (
      <SshMachineAdeaSettings
        runtime={runtime as never}
        machine="box"
        title="box"
        connected={false}
      />
    ),
    container
  )
  await settle()
  expect(container.textContent).toContain('Not set up')
  ;[...container.querySelectorAll('button')].find((b) => b.textContent === 'Set up')!.click()
  await settle()
  expect(document.body.querySelector('[data-adea-setup="box"]')).not.toBeNull()
  dispose()
  container.remove()
})

function noop(): void {}

const menuItem = (text: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (element) => element.textContent?.trim() === text
  )
const openAdeaMenu = async (title: string) => {
  const trigger = document.querySelector<HTMLElement>(`[aria-label="ADEA on ${title}"]`)
  if (!trigger) throw new Error(`no Adea menu for ${title}`)
  trigger.click()
  await settle()
}

test('an SSH row in Your machines offers Set up Adea, which opens the setup dialog', async () => {
  const { MachinesPane } = await import('../src/machines/machines-pane')
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(
    () => (
      <MachinesPane
        variant="settings"
        machines={[
          { name: 'box', hostname: 'box', state: 'connected', version: '1', temporary: false },
        ]}
        roots={[]}
        busy={false}
        add={{ step: 'idle' }}
        gitStatus={() => undefined}
        onStartAdd={noop}
        onApproveHostKey={noop}
        onInstall={noop}
        onCancelAdd={noop}
        onReconnect={noop}
        onRemove={noop}
        onAddRoot={noop}
        onRemoveRoot={noop}
        onCheckGit={noop}
        adeaSetup={async (body) => ({ machine: 'box', step: body.step }) as MachineAdeaStep}
        adeaService={async (machine, action) => ({
          machine,
          action,
          installed: true,
          running: true,
        })}
      />
    ),
    container
  )
  try {
    await openAdeaMenu('box')
    expect(menuItem('Restart')).toBeUndefined()
    menuItem('Set up ADEA')!.click()
    for (let tick = 0; tick < 3; tick += 1) await settle()
    expect(document.querySelector('[data-adea-setup="box"]')).not.toBeNull()
  } finally {
    dispose()
    container.remove()
  }
})

test('once Adea is connected, the row menu runs the service actions and shows the logs', async () => {
  const { SshAdeaMenu } = await import('../src/machines/ssh-adea-menu')
  const calls: string[] = []
  const restarting = Promise.withResolvers<void>()
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(
    () => (
      <SshAdeaMenu
        machine="box"
        title="Lab box"
        connected
        onSetUp={() => calls.push('setup')}
        service={async (machine, action) => {
          calls.push(`${machine}:${action}`)
          if (action === 'restart') await restarting.promise
          return {
            machine,
            action,
            installed: true,
            running: true,
            ...(action === 'logs' ? { lines: ['serve: listening'] } : {}),
          }
        }}
      />
    ),
    container
  )
  try {
    await openAdeaMenu('Lab box')
    expect(menuItem('Set up ADEA')).toBeUndefined()
    menuItem('Restart')!.click()
    await settle()
    // The closing menu gives focus back to its button, which a disabled one could not keep.
    const trigger = container.querySelector<HTMLButtonElement>('[data-ssh-adea-menu="box"]')!
    expect(trigger.disabled).toBe(false)
    restarting.resolve()
    await settle()
    await openAdeaMenu('Lab box')
    menuItem('Logs')!.click()
    for (let tick = 0; tick < 3; tick += 1) await settle()
    expect(calls).toEqual(['box:restart', 'box:logs'])
    expect(document.body.textContent).toContain('ADEA logs on Lab box')
    expect(document.body.textContent).toContain('serve: listening')
    // Long logs scroll from the keyboard too.
    expect(document.body.querySelector<HTMLElement>('pre[role="region"]')?.tabIndex).toBe(0)
  } finally {
    dispose()
    container.remove()
  }
})
