// A session has one lane of each kind; the pane offers only the kinds it does not have yet, opens
// the lane it was asked for and can close it again. The floating preview shows the page itself.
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

const lane = (id: string, kind: string, state = 'provisioning') => ({
  id,
  scope: SCOPE,
  runtimeSessionId: 'session-1',
  kind,
  state,
  generation: 1,
  automationOwner: 'agent',
  profileId: 'profile-000000000000000000',
})

const settled = async () => {
  for (let tick = 0; tick < 5; tick += 1) await settle()
}

function fakeRuntime() {
  const commands: DevCommand[] = []
  let lanes = [lane('lane-1', 'task_owned')]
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
      const body = command.body as Record<string, string>
      switch (command.operation) {
        case 'dev.browser.lanes':
          return ok({ items: lanes })
        case 'dev.browser.profilePolicies':
          return ok({ items: [{ id: 'policy-1', scope: SCOPE }] })
        case 'dev.browser.laneCreate': {
          const created = lane('lane-2', body.kind!)
          lanes = [...lanes, created]
          return ok(created)
        }
        case 'dev.browser.laneClose':
          lanes = lanes.filter((item) => item.id !== body.browserLaneId)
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

describe('Browser pane lanes', () => {
  test('offers the kinds the session has no lane of, opens one and closes it', async () => {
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
        <Loading fallback={null}>
          <BrowserPane context={context} />
        </Loading>
      ),
      container
    )
    const button = (text: string) =>
      [...container.querySelectorAll('button')].find((item) => item.textContent?.trim() === text)
    const offered = () =>
      [...container.querySelectorAll('button')]
        .map((item) => item.textContent?.trim() ?? '')
        .filter((text) => text.startsWith('New '))
    await settled()
    await pickMenuItem(container, 'Site settings', 'Lanes and ports')
    await settled()
    const before = offered()
    expect(before.length).toBeGreaterThan(0)
    expect(before.some((text) => text.includes('Task-owned'))).toBe(false)
    expect(button('Close lane')).toBeUndefined()

    button(before[0]!)!.click()
    await settled()
    expect(offered()).toHaveLength(before.length - 1)
    // The lane just opened is the one in front, so closing closes it.
    button('Close lane')!.click()
    await settled()
    const closed = commands.find((command) => command.operation === 'dev.browser.laneClose')
    expect(closed?.body).toMatchObject({ browserLaneId: 'lane-2', expectedGeneration: 1 })
    expect(offered()).toEqual(before)
    dispose()
  })
})
