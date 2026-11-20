// Back and Forward keep their place until the lane actually shows the page they asked for. A Back
// whose navigation the runtime rejects leaves the history where it was so it can be pressed again;
// a step that never starts is dropped the same way (browser-toolbar-models.test.ts). The DOM is registered
// before the components load because Solid's browser build decides what it is when imported.
import { afterAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { Loading, createSignal } = await import('solid-js')
const { BrowserPane } = await import('../src/browser/browser-pane')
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

const settle = async (ticks = 5) => {
  for (let tick = 0; tick < ticks; tick += 1) await new Promise((resolve) => setTimeout(resolve, 5))
}

function fakeRuntime() {
  const navigations: string[] = []
  const state = { url: 'http://a.test/', rejectNavigate: false }
  const runtime = {
    state: () => ({ status: 'ready' }),
    capabilitySnapshot: async () => {
      throw new Error('not used')
    },
    streams: () => ({
      connect: () => ({ open: true, send: () => undefined, close: () => undefined }),
    }),
    execute: async (command: DevCommand): Promise<DevReply> => {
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
                automationOwner: 'agent',
                profileId: 'profile-000000000000000000',
              },
            ],
          })
        case 'dev.browser.targets':
          return ok({
            items: [
              {
                id: 'target-1',
                browserLaneId: 'lane-1',
                type: 'page',
                url: state.url,
                title: '',
                generation: 1,
              },
            ],
          })
        case 'dev.browser.navigate': {
          const url = (command.body as { url: string }).url
          navigations.push(url)
          if (state.rejectNavigate)
            return {
              schemaVersion: 1,
              operation: command.operation,
              requestId: command.requestId,
              ok: false,
              error: { code: 'browser_navigation_failed', retryable: true, message: 'net::ERR' },
            } as unknown as DevReply
          state.url = url
          return ok({ browserLaneId: 'lane-1', targetId: 'target-1', finalUrl: url })
        }
        case 'dev.browser.attach':
        case 'dev.browser.input':
          return ok({ id: `grant-${command.requestId}`, expiresAt: '2099-01-01T00:00:00Z' })
        default:
          return ok({ items: [] })
      }
    },
  } as unknown as DevRuntimeService
  return { runtime, navigations, state }
}

describe('Browser pane back and forward', () => {
  test('a refused Back keeps the history where it was, and can be retried', async () => {
    const { runtime, navigations, state } = fakeRuntime()
    const [session, setSession] = createSignal(true)
    const context = (): DevUtilityContext => ({
      view: 'dev',
      runtime,
      scope: SCOPE,
      ...(session() ? { projectId: 'project-1' } : {}),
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
    await settle()

    const button = (name: string) =>
      container.querySelector(`button[aria-label="${name}"]`) as HTMLButtonElement
    // The toolbar's buttons stay focusable when off, so they say so with aria-disabled.
    const off = (name: string) => button(name).getAttribute('aria-disabled') === 'true'
    const url = container.querySelector('input[aria-label="URL"]') as HTMLInputElement
    // The person focuses the field and types: input commits the draft the field shows.
    url.focus()
    await settle()
    url.value = 'http://b.test/'
    url.dispatchEvent(new Event('input', { bubbles: true }))
    // Typing and pressing Enter are separate tasks, so the draft is applied before the submit.
    await settle()
    url.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await settle()
    expect(navigations).toEqual(['http://b.test/'])
    expect(off('Back')).toBe(false)
    expect(off('Forward')).toBe(true)

    // The runtime rejects the Back: still on b, Back still offered, and it can be retried.
    state.rejectNavigate = true
    button('Back').click()
    await settle()
    expect(navigations).toEqual(['http://b.test/', 'http://a.test/'])
    expect(off('Back')).toBe(false)
    expect(off('Forward')).toBe(true)

    // No session to run it in: Back is off, nothing is sent, and the lane's history is still there
    // when the session comes back.
    setSession(false)
    await settle()
    expect(off('Back')).toBe(true)
    button('Back').click()
    await settle()
    expect(navigations).toHaveLength(2)
    setSession(true)
    await settle()
    expect(off('Back')).toBe(false)
    expect(off('Forward')).toBe(true)

    // The retry goes through and the history moves once the lane shows a.
    state.rejectNavigate = false
    button('Back').click()
    await settle()
    expect(navigations).toEqual(['http://b.test/', 'http://a.test/', 'http://a.test/'])
    expect(off('Back')).toBe(true)
    expect(off('Forward')).toBe(false)
    dispose()
  })
})
