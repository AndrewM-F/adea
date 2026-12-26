// Settings › Machines › Pi Roam: the switch saves before Roam is asked to follow it, and a failed
// start says what helps.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RoamHostAction, RoamHostStatus } from '@adea-ai/types/roam'

GlobalRegistrator.register()

const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')
const { until } = await import('./until')
const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { WorkspaceSettingsPanel } = await import('../../src/workspace-settings')
const { defaultWorkspacePreferences } = await import('../../src/platform')
const { RoamHostSection } = await import('../../src/roam/host-settings')

let dispose = () => {}
afterEach(() => {
  dispose()
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  await Bun.sleep(0)
  flush()
}
const button = (name: string) =>
  [...document.querySelectorAll('button')].find((one) => one.textContent?.trim() === name)

async function show(first: RoamHostStatus | 'elsewhere', on = first !== 'elsewhere' && first.on) {
  let status = first
  const log: string[] = []
  const [enabled, setEnabled] = createSignal(on)
  dispose = render(
    () => (
      <RoamHostSection
        enabled={enabled()}
        onEnabledChange={async (next) => {
          log.push(`save ${next}`)
          setEnabled(next)
        }}
        host={async (action: RoamHostAction) => {
          if (action !== 'status' && action !== 'begin') log.push(action)
          if (status === 'elsewhere') throw Object.assign(new Error('off'), { code: 'off' })
          return status
        }}
      />
    ),
    document.body
  )
  await settle()
  return {
    log,
    settle,
    button,
    answer: (next: RoamHostStatus) => (status = next),
    text: () => document.body.textContent ?? '',
    state: () => document.querySelector('[data-roam-status]')?.getAttribute('data-roam-status'),
    toggle: () => document.querySelector<HTMLElement>('[role="switch"]')!.click(),
  }
}

test('turning it on saves the choice first and then shows the download', async () => {
  const page = await show({ on: false, state: 'off' })
  expect(page.state()).toBe('off')
  page.answer({
    on: true,
    state: 'installing',
    phase: 'downloading',
    receivedBytes: 20_000_000,
    totalBytes: 110_000_000,
  })
  page.toggle()
  await page.settle()
  await page.settle()
  expect(page.log).toEqual(['save true', 'apply'])
  expect(page.state()).toBe('installing')
  expect(page.text()).toContain('20 of 110 MB')
})

test('turned off or reinstalled, Roam no longer counts as one that worked here', async () => {
  const KEPT = 'adea.roam.usable-once'
  localStorage.setItem(KEPT, '["w1"]')
  const failed = await show({ on: true, state: 'failed', code: 'start_failed' })
  failed.button('Try again')!.click()
  await failed.settle()
  expect(localStorage.getItem(KEPT)).toBe('["w1"]')
  failed.button('Reinstall')!.click()
  await failed.settle()
  expect(localStorage.getItem(KEPT)).toBeNull()
  dispose()
  localStorage.setItem(KEPT, '["w1"]')
  const page = await show({ on: true, state: 'ready' })
  page.answer({ on: false, state: 'stopping' })
  page.toggle()
  await page.settle()
  await page.settle()
  expect(page.log).toEqual(['save false', 'apply'])
  expect(localStorage.getItem(KEPT)).toBeNull()
})

const theSwitch = () => document.querySelector<HTMLInputElement>('[role="switch"]')!

test('on by default, it says what is downloaded and how to say no, and off is saved', async () => {
  const [enabled, setEnabled] = createSignal<boolean | undefined>(undefined)
  const asked: string[] = []
  let status: RoamHostStatus = {
    on: true,
    byDefault: true,
    state: 'installing',
    phase: 'downloading',
    receivedBytes: 20_000_000,
    totalBytes: 120_000_000,
  }
  dispose = render(
    () => (
      <RoamHostSection
        enabled={enabled()}
        onEnabledChange={async (next) => {
          asked.push(`save ${next}`)
          setEnabled(next)
        }}
        host={async (action) => {
          asked.push(action)
          return status
        }}
      />
    ),
    document.body
  )
  await settle()
  // To look at it is a first need of it.
  expect(asked).toEqual(['begin'])
  expect(theSwitch().checked).toBe(true)
  const text = document.body.textContent ?? ''
  expect(text).toContain('20 of 120 MB')
  expect(text).toContain('about 120 MB, and about 520 MB on disk')
  expect(text).toContain('Turn it off here')
  status = { on: false, state: 'off' }
  theSwitch().click()
  await settle()
  await settle()
  expect(asked).toEqual(['begin', 'save false', 'apply'])
  expect(theSwitch().checked).toBe(false)
  expect(document.body.textContent).not.toContain('On by default')
})

test('unpacking and a slow first start say that they can take minutes, not that they failed', async () => {
  const bytes = { receivedBytes: 110_000_000, totalBytes: 110_000_000 }
  const unpacking = await show({ on: true, state: 'installing', phase: 'unpacking', ...bytes })
  expect(unpacking.text()).toContain('Unpacking can take a few minutes')
  dispose()
  const starting = await show({ on: true, state: 'starting' })
  expect(starting.text()).toContain('The first start can take a few minutes')
  expect(starting.button('Try again')).toBeUndefined()
})

test('a failed start says what helps and offers both ways out', async () => {
  const page = await show({ on: true, state: 'failed', code: 'offline' })
  expect(page.text()).toContain('Connect to the internet')
  page.button('Try again')!.click()
  await page.settle()
  page.button('Reinstall')!.click()
  await page.settle()
  expect(page.log).toEqual(['retry', 'reinstall'])
})

test('a workspace whose place is gone says how to get it back, and offers no reinstall', async () => {
  const page = await show({ on: true, state: 'failed', code: 'place_gone' })
  expect(page.text()).toContain('Restore it there, then try again')
  expect(page.button('Reinstall')).toBeUndefined()
  page.button('Try again')!.click()
  await page.settle()
  expect(page.log).toEqual(['retry'])
})

test('a system without Roam offers no retry', async () => {
  const page = await show({ on: true, state: 'failed', code: 'unsupported' })
  expect(page.text()).toContain('isn’t available for this computer')
  expect(page.button('Try again')).toBeUndefined()
})

test('an account’s workspace says that its chats do not use it', async () => {
  const page = await show('elsewhere', true)
  expect(page.text()).toContain('don’t use Pi Roam yet')
  expect(page.state()).toBeUndefined()
})

test('while the choice is saved it is not called an account’s workspace', async () => {
  const [enabled, setEnabled] = createSignal(false)
  const saving = Promise.withResolvers<boolean>()
  dispose = render(
    () => (
      <RoamHostSection
        enabled={enabled()}
        onEnabledChange={(next) => {
          setEnabled(next)
          return saving.promise
        }}
        host={async () => ({ on: false, state: 'off' })}
      />
    ),
    document.body
  )
  await settle()
  document.querySelector<HTMLElement>('[role="switch"]')!.click()
  await settle()
  expect(document.body.textContent).not.toContain('This workspace is shared')
  saving.resolve(true)
  await settle()
  await settle()
  expect(document.body.textContent).toContain('This workspace is shared')
})

test('a choice that was not saved is said', async () => {
  clearRecordedToasts()
  dispose = render(
    () => (
      <RoamHostSection
        enabled={false}
        onEnabledChange={async () => false}
        host={async () => ({ on: false, state: 'off' })}
      />
    ),
    document.body
  )
  await settle()
  document.querySelector<HTMLElement>('[role="switch"]')!.click()
  await settle()
  expect(recordedTitles()).toEqual(['Couldn’t change it. Try again.'])
})

const off = async () => ({ on: false, state: 'off' }) as const
const control = () =>
  document.querySelector<HTMLInputElement>('input[aria-label="Run my chats with Pi Roam"]')

test('in Settings, a choice that could not be saved goes back to what it was', async () => {
  clearRecordedToasts()
  const services = {
    app: { platform: 'desktop' },
    settings: {
      load: async () => defaultWorkspacePreferences,
      save: async () => Promise.reject(new Error('disk')),
    },
    roamHost: off,
  }
  dispose = render(
    () => (
      <WorkspaceSettingsPanel
        section="machines"
        accountAuthenticated={false}
        accountLabel=""
        agents={[]}
        busy={false}
        onClose={() => {}}
        onSelectSection={() => {}}
        onOpenAgents={() => {}}
        onSignIn={() => {}}
        onSignOut={() => {}}
        services={services as never}
        workspace={{ id: 'w1', name: 'Work' } as never}
      />
    ),
    document.body
  )
  await until(() => Boolean(control()), 'the switch')
  control()!.click()
  await until(() => recordedTitles().length > 0, 'the notice')
  await until(() => !control()!.checked, 'the switch off again')
  expect(document.body.textContent).not.toContain('This workspace is shared')
})
