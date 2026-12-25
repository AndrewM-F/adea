// Settings › Machines › Harnesses › Launch defaults: the two switches and each harness's extra
// flags write through the host with the version they read, and a refused save is a toast followed
// by a fresh read, never a guessed state.
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { HarnessLaunchDefaultsService, HarnessLaunchDefaultsState } from '../../src/platform'

GlobalRegistrator.register()

const { recordedToasts, clearRecordedToasts } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { HarnessLaunchDefaults } = await import('../../src/harness-launch-defaults')

let dispose: (() => void) | undefined
beforeEach(() => clearRecordedToasts())
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 8; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

function fakeService(refuse = false) {
  let state: HarnessLaunchDefaultsState = {
    skipPermissions: false,
    fullscreen: true,
    extraFlags: [],
    version: 0,
  }
  const updates: unknown[] = []
  const service: HarnessLaunchDefaultsService = {
    read: async () => state,
    update: async (input) => {
      updates.push(input)
      if (refuse) throw { code: 'invalid_state', message: 'these flags cannot be passed' }
      const { expectedVersion: _version, extraFlags, ...toggles } = input
      state = {
        ...state,
        ...toggles,
        extraFlags: extraFlags
          ? [
              ...state.extraFlags.filter((entry) => entry.family !== extraFlags.family),
              ...(extraFlags.flags.trim()
                ? [{ ...extraFlags, flags: extraFlags.flags.trim() }]
                : []),
            ]
          : state.extraFlags,
        version: state.version + 1,
      }
      return state
    },
  }
  return { service, updates }
}

const mount = (service: HarnessLaunchDefaultsService) => {
  const container = document.createElement('div')
  document.body.append(container)
  dispose = render(
    () => (
      <HarnessLaunchDefaults
        service={service}
        rows={[{ harnessId: 'antigravity', displayName: 'Antigravity' }]}
      />
    ),
    container
  )
  return container
}

test('turning on Skip permission prompts writes it with the version that was read', async () => {
  const { service, updates } = fakeService()
  const container = mount(service)
  await settle()
  const toggle = container.querySelector<HTMLElement>('[aria-label="Skip permission prompts"]')!
  expect(toggle).not.toBeNull()
  toggle.click()
  await settle()
  expect(updates).toEqual([{ skipPermissions: true, expectedVersion: 0 }])
})

test("a harness's extra flags save on Enter, and unchanged text writes nothing", async () => {
  const { service, updates } = fakeService()
  const container = mount(service)
  await settle()
  const input = container.querySelector<HTMLInputElement>(
    '[aria-label="Extra flags for Antigravity"]'
  )!
  input.dispatchEvent(new FocusEvent('blur'))
  await settle()
  expect(updates).toEqual([])
  input.value = '--model x'
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await settle()
  expect(updates).toEqual([
    { extraFlags: { family: 'antigravity', flags: '--model x' }, expectedVersion: 0 },
  ])
})

test('a refused save is a toast', async () => {
  const { service } = fakeService(true)
  const container = mount(service)
  await settle()
  const input = container.querySelector<HTMLInputElement>(
    '[aria-label="Extra flags for Antigravity"]'
  )!
  input.value = '--x; rm'
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await settle()
  const failure = recordedToasts.find((entry) => entry.tone === 'error')
  expect(failure?.title).toContain('these flags cannot be passed')
  expect(container.querySelector('[role="alert"]')).toBeNull()
})

test('the controls stay enabled during a save, and the next save waits for it', async () => {
  const { service, updates } = fakeService()
  let release: (() => void) | undefined
  const container = mount({
    ...service,
    update: async (input) => {
      await new Promise<void>((resolve) => {
        release = resolve
      })
      return service.update(input)
    },
  })
  await settle()
  const control = (name: string) =>
    container.querySelector<HTMLInputElement>(`input[aria-label="${name}"]`)!
  control('Full screen').focus()
  control('Full screen').click()
  await settle()
  // Disabling them dropped focus from the switch, or from the field the person tabbed to.
  expect(control('Full screen').disabled).toBe(false)
  expect(control('Extra flags for Antigravity').disabled).toBe(false)
  expect(document.activeElement).toBe(control('Full screen'))
  control('Skip permission prompts').click()
  await settle()
  release?.()
  await settle()
  release?.()
  await settle()
  expect(updates).toEqual([
    { fullscreen: false, expectedVersion: 0 },
    { skipPermissions: true, expectedVersion: 1 },
  ])
})
