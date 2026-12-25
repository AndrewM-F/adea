// The Browser pane's live page attaches the lane's video and input streams once per lane and
// generation. Re-reading the lanes (after Take over or Release, say) hands back new lane objects
// for the same lane; the page used to be keyed on the object, so every re-read tore the page
// down and attached both streams again, and reset an open cookie import. The DOM is registered before the components load because
// Solid's browser build decides what it is when imported.
import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { Loading } = await import('solid-js')
const { BrowserPane } = await import('../src/browser/browser-pane')
const { pause } = await import('./until')

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})
type DevRuntimeService = import('../src/platform').DevRuntimeService
type DevUtilityContext = import('../src/utility-context').DevUtilityContext

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

const settle = () => pause(5)

/** Opens one of the toolbar's menus and picks an item: Import cookies sits in Site settings. */
async function pickMenuItem(container: HTMLElement, trigger: string, item: string) {
  // ui-sdk menus open on a click of the trigger and choose an item on its click.
  const button = container.querySelector(`[aria-label="${trigger}"]`) as HTMLElement
  button.click()
  for (let tick = 0; tick < 3; tick += 1) await settle()
  const entry = [...document.querySelectorAll('[role="menuitem"]')].find(
    (element) => element.textContent?.trim() === item
  ) as HTMLElement | undefined
  if (!entry) throw new Error(`no ${item} in ${trigger}`)
  entry.click()
  for (let tick = 0; tick < 3; tick += 1) await settle()
}

function fakeRuntime() {
  const commands: DevCommand[] = []
  let owner = 'agent'
  const runtime = {
    state: () => ({ status: 'ready' }),
    capabilitySnapshot: async () => {
      throw new Error('not used')
    },
    streams: () => ({
      connect: () => ({ open: true, send: () => undefined, close: () => undefined }),
    }),
    execute: async (command: DevCommand): Promise<DevReply> => {
      commands.push(command)
      const ok = (value: unknown) =>
        ({
          schemaVersion: 1,
          operation: command.operation,
          requestId: command.requestId,
          ok: true,
          value,
        }) as DevReply
      switch (command.operation) {
        case 'dev.browser.lanes':
          return ok({
            items: [
              {
                id: 'lane-1',
                scope: SCOPE,
                runtimeSessionId: 'session-1',
                kind: 'task_owned',
                state: 'ready',
                generation: 1,
                automationOwner: owner,
                profileId: 'profile-000000000000000000',
              },
            ],
          })
        case 'dev.browser.takeover':
          owner = 'human_takeover'
          return ok({})
        case 'dev.browser.attach':
        case 'dev.browser.input':
          return ok({ id: `grant-${command.requestId}`, expiresAt: '2099-01-01T00:00:00Z' })
        default:
          return ok({ items: [] })
      }
    },
  } as unknown as DevRuntimeService
  return { runtime, commands }
}

describe('Browser pane lane refresh', () => {
  test('re-reading the same lane keeps the live page and its streams', async () => {
    const { runtime, commands } = fakeRuntime()
    const context = (): DevUtilityContext => ({
      view: 'dev',
      runtime,
      scope: SCOPE,
      projectId: 'project-1',
      runtimeSessionId: 'session-1',
      sessionGeneration: 1,
      revision: 1,
    })
    const container = document.createElement('div')
    document.body.appendChild(container)
    const dispose = render(
      () => (
        // As the utility host mounts it: a pane's first reads suspend into a Loading.
        <Loading fallback={null}>
          <BrowserPane context={context} />
        </Loading>
      ),
      container
    )
    for (let tick = 0; tick < 5; tick += 1) await settle()
    const attaches = () =>
      commands.filter((command) => command.operation === 'dev.browser.attach').length
    expect(attaches()).toBe(1)
    const page = container.querySelector('canvas')
    expect(page).not.toBeNull()
    await pickMenuItem(container, 'Site settings', 'Import cookies')
    await settle()
    const cookiePanel = container.querySelector('.dev-browser__cookies')
    expect(cookiePanel).not.toBeNull()
    await pickMenuItem(container, 'Site settings', 'Lanes and ports')
    await settle()
    const takeOver = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Take over'
    )
    takeOver?.click()
    for (let tick = 0; tick < 5; tick += 1) await settle()
    expect(container.textContent).toContain('Release capture')
    expect(attaches()).toBe(1)
    expect(container.querySelector('canvas')).toBe(page)
    expect(container.querySelector('.dev-browser__cookies')).toBe(cookiePanel)
    dispose()
  })

  // The pane sits under a Loading boundary in the Dev view. Opening Import cookies, and a re-read
  // of what it already shows (the lanes after Take over, the cookie sources on Reload sources), used
  // to suspend that boundary, which took the whole pane out, live page included, and put it back.
  test('re-reads under a Loading boundary never show its fallback', async () => {
    const { runtime, commands } = fakeRuntime()
    const context = (): DevUtilityContext => ({
      view: 'dev',
      runtime,
      scope: SCOPE,
      projectId: 'project-1',
      runtimeSessionId: 'session-1',
      sessionGeneration: 1,
      revision: 1,
    })
    let fallbacks = 0
    const Fallback = () => {
      fallbacks += 1
      return <p>Loading</p>
    }
    const container = document.createElement('div')
    document.body.appendChild(container)
    const dispose = render(
      () => (
        <Loading fallback={<Fallback />}>
          <BrowserPane context={context} />
        </Loading>
      ),
      container
    )
    for (let tick = 0; tick < 5; tick += 1) await settle()
    const pane = container.querySelector('.dev-browser')
    const page = container.querySelector('canvas')
    expect(page).not.toBeNull()
    const shownBefore = fallbacks
    // Opening the panel is its sources' first read: the panel shows its own Loading… line.
    await pickMenuItem(container, 'Site settings', 'Import cookies')
    for (let tick = 0; tick < 3; tick += 1) await settle()
    const cookiePanel = container.querySelector('.dev-browser__cookies')
    expect(cookiePanel).not.toBeNull()
    const reload = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Reload sources'
    )
    reload?.click()
    for (let tick = 0; tick < 3; tick += 1) await settle()
    await pickMenuItem(container, 'Site settings', 'Lanes and ports')
    await settle()
    const takeOver = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Take over'
    )
    takeOver?.click()
    for (let tick = 0; tick < 5; tick += 1) await settle()
    expect(container.textContent).toContain('Release capture')
    expect(
      commands.filter((command) => command.operation === 'dev.browser.cookieSources').length
    ).toBe(2)
    expect(fallbacks).toBe(shownBefore)
    expect(container.querySelector('.dev-browser')).toBe(pane)
    expect(container.querySelector('canvas')).toBe(page)
    expect(container.querySelector('.dev-browser__cookies')).toBe(cookiePanel)
    dispose()
  })
})
