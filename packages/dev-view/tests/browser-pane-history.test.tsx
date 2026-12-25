// Back and Forward keep their place until the lane actually shows the page they asked for. A Back
// whose navigation the runtime rejects leaves the history where it was so it can be pressed again;
// a step that never starts is dropped the same way (browser-toolbar-models.test.ts). The DOM is registered
// before the components load because Solid's browser build decides what it is when imported.
import { afterAll, describe, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand, DevReply, DevStreamFrame, Scope } from '@adea-ai/types/dev-runtime'
import { decodeCbor, encodeCbor } from '@adea-ai/types/dev-runtime-browser'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { Loading, createSignal } = await import('solid-js')
const { BrowserPane } = await import('../src/browser/browser-pane')
const { promisesSettled, until } = await import('./until')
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

function fakeRuntime() {
  const navigations: string[] = []
  /** Every page view the pane opened, as `lane@generation`. */
  const attached: string[] = []
  type Connect = Parameters<ReturnType<DevRuntimeService['streams']>['connect']>
  /** The page's streams: what the pane sent on them, and how the lane answers. */
  const streams: { sent: unknown[]; onFrame: Connect[1]['onFrame'] }[] = []
  const state = {
    url: 'http://a.test/',
    rejectNavigate: false,
    lanes: [{ id: 'lane-1', state: 'ready', generation: 1 }],
    /** The browsers the pane asked for. */
    created: 0,
    /** Holds a navigation to this address until it is answered. */
    held: new Map<string, PromiseWithResolvers<void>>(),
  }
  const runtime = {
    state: () => ({ status: 'ready' }),
    capabilitySnapshot: async () => {
      throw new Error('not used')
    },
    streams: () => ({
      connect: (_grant: unknown, handlers: Connect[1]) => {
        const stream = { sent: [] as unknown[], onFrame: handlers.onFrame }
        streams.push(stream)
        return {
          open: true,
          send: (frame: unknown) => stream.sent.push(frame),
          close: () => undefined,
        }
      },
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
            items: state.lanes.map((lane) => ({
              ...lane,
              scope: SCOPE,
              runtimeSessionId: 'session-1',
              kind: 'task_owned',
              automationOwner: 'agent',
              profileId: 'profile-000000000000000000',
            })),
          })
        case 'dev.browser.profilePolicies':
          return ok({ items: [{ id: 'default:task_owned', scope: SCOPE }] })
        case 'dev.browser.laneCreate':
          state.created += 1
          state.lanes.push({ id: `lane-${state.created + 1}`, state: 'ready', generation: 1 })
          return ok({ id: `lane-${state.created + 1}` })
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
          await state.held.get(url)?.promise
          if (state.rejectNavigate || state.held.has(url))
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
        case 'dev.browser.attach': {
          const lane = command.body as { browserLaneId: string; expectedGeneration: number }
          attached.push(`${lane.browserLaneId}@${lane.expectedGeneration}`)
          return ok({ id: `grant-${command.requestId}`, expiresAt: '2099-01-01T00:00:00Z' })
        }
        case 'dev.browser.input':
          return ok({ id: `grant-${command.requestId}`, expiresAt: '2099-01-01T00:00:00Z' })
        default:
          return ok({ items: [] })
      }
    },
  } as unknown as DevRuntimeService
  return { runtime, navigations, attached, state, streams }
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

    const button = (name: string) =>
      container.querySelector(`button[aria-label="${name}"]`) as HTMLButtonElement
    // The toolbar's buttons stay focusable when off, so they say so with aria-disabled.
    const off = (name: string) => button(name).getAttribute('aria-disabled') === 'true'
    const field = () => container.querySelector<HTMLInputElement>('input[aria-label="URL"]')
    await until(() => field() !== null && button('Back') !== null, 'the toolbar')
    // The fake runtime answers the lane and target reads through promises alone.
    await promisesSettled()
    const url = field()!
    // The person focuses the field and types: input commits the draft the field shows.
    url.focus()
    await promisesSettled()
    url.value = 'http://b.test/'
    url.dispatchEvent(new Event('input', { bubbles: true }))
    // Typing and pressing Enter are separate tasks, so the draft is applied before the submit.
    await promisesSettled()
    url.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await until(() => navigations.length === 1 && !off('Back'), 'the navigation to b')
    expect(navigations).toEqual(['http://b.test/'])
    expect(off('Back')).toBe(false)
    expect(off('Forward')).toBe(true)

    // The runtime rejects the Back: still on b, Back still offered, and it can be retried.
    state.rejectNavigate = true
    button('Back').click()
    await until(() => navigations.length === 2, 'the refused Back')
    await promisesSettled()
    expect(navigations).toEqual(['http://b.test/', 'http://a.test/'])
    expect(off('Back')).toBe(false)
    expect(off('Forward')).toBe(true)

    // No session to run it in: Back is off, nothing is sent, and the lane's history is still there
    // when the session comes back.
    setSession(false)
    await until(() => off('Back'), 'Back turned off')
    button('Back').click()
    await promisesSettled()
    expect(navigations).toHaveLength(2)
    setSession(true)
    await until(() => !off('Back'), 'Back offered again')
    expect(off('Forward')).toBe(true)

    // The retry goes through and the history moves once the lane shows a.
    state.rejectNavigate = false
    button('Back').click()
    await until(() => navigations.length === 3 && off('Back'), 'the retried Back')
    expect(navigations).toEqual(['http://b.test/', 'http://a.test/', 'http://a.test/'])
    expect(off('Back')).toBe(true)
    expect(off('Forward')).toBe(false)
    dispose()
  })
})

describe('Browser pane address field', () => {
  test('a new address may be typed while a page loads; the one it takes over from is no error', async () => {
    const { runtime, navigations, state } = fakeRuntime()
    state.held.set('http://slow.test/', Promise.withResolvers<void>())
    state.held.set('http://slower.test/', Promise.withResolvers<void>())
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
    const failures: unknown[] = []
    const { toast } = await import('@adea-ai/ui/components/ui/toast')
    const error = spyOn(toast, 'error').mockImplementation((message) => {
      failures.push(message)
      return 0
    })
    const dispose = render(
      () => (
        <Loading fallback={null}>
          <BrowserPane context={context} />
        </Loading>
      ),
      container
    )
    const field = () => container.querySelector<HTMLInputElement>('input[aria-label="URL"]')!
    await until(() => field() !== null, 'the toolbar')
    await promisesSettled()
    const type = async (value: string) => {
      field().value = value
      field().dispatchEvent(new Event('input', { bubbles: true }))
      await promisesSettled()
    }
    const enter = async () => {
      field()
        .closest('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await promisesSettled()
    }
    field().focus()
    await type('http://slow.test/')
    await enter()
    await type('http://slower.test/')
    await enter()
    expect(navigations).toEqual(['http://slow.test/', 'http://slower.test/'])

    // The page moves by itself while the person types the next address.
    await type('http://b.te')
    state.url = 'http://a.test/moved'
    state.held.get('http://slow.test/')!.resolve()
    await promisesSettled()
    expect(failures).toEqual([])
    expect(field().value).toBe('http://b.te')

    state.held.get('http://slower.test/')!.resolve()
    await until(() => failures.length === 1, 'the failure of the newest navigation')
    expect(field().value).toBe('http://b.te')
    dispose()
    error.mockRestore()
  })
})

describe('Browser pane lane', () => {
  test('the page view follows its lane to a new generation, and a lane that is gone is replaced', async () => {
    const { runtime, attached, state, streams } = fakeRuntime()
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
    await until(() => attached.length === 1, 'the page view')
    await promisesSettled()
    const end = (code: string) => {
      for (const stream of streams.splice(0))
        stream.onFrame({ type: 'close', code } as unknown as DevStreamFrame)
    }

    // Esc in the page, or an agent, released the lane.
    state.lanes = [{ id: 'lane-1', state: 'ready', generation: 2 }]
    end('stale_generation')
    await until(() => attached.length === 2, 'the page view of the new generation')
    expect(attached).toEqual(['lane-1@1', 'lane-1@2'])
    await promisesSettled()

    // An agent closed it: the host still lists it.
    state.lanes = [{ id: 'lane-1', state: 'closed', generation: 2 }]
    end('normal')
    await until(() => attached.length === 3, 'the page view of the next lane')
    expect(attached.at(-1)).toBe('lane-2@1')
    expect(state.created).toBe(1)
    await promisesSettled()

    // The host restarted and knows none.
    state.lanes = []
    end('stale_generation')
    await until(() => attached.length === 4, 'the page view after the restart')
    expect(attached.at(-1)).toBe('lane-3@1')
    dispose()
  })
})

describe('Browser pane clipboard', () => {
  test('text goes both ways: pastes, copies, composed text, suggestions and a sign-in', async () => {
    const { runtime, streams } = fakeRuntime()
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
    await until(() => streams.length === 2, 'the page streams')
    await promisesSettled()
    const keys = container.querySelector('textarea')!
    const inputs = () =>
      streams.flatMap((stream) =>
        (stream.sent as { type: string; bytes: Uint8Array }[]).flatMap((frame) =>
          frame.type === 'input'
            ? [
                {
                  size: frame.bytes.byteLength,
                  ...(decodeCbor(frame.bytes).value as {
                    events: { t: string; id?: number; text?: string }[]
                  }),
                },
              ]
            : []
        )
      )

    const pasted = `${'x'.repeat(5000)}${'日本😀'.repeat(1000)}`
    const paste = new Event('paste', { bubbles: true, cancelable: true })
    Object.assign(paste, { clipboardData: { getData: () => pasted } })
    keys.dispatchEvent(paste)
    await promisesSettled()
    const parts = inputs()
    expect(Math.max(...parts.map((part) => part.size))).toBeLessThanOrEqual(4096)
    expect(parts.flatMap((part) => part.events.map((event) => event.text)).join('')).toBe(pasted)

    const written: string[] = []
    const write = spyOn(navigator.clipboard, 'write').mockImplementation(async (items) => {
      written.push(await (await items[0]!.getType('text/plain')).text())
    })
    keys.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'c', code: 'KeyC', ctrlKey: true, bubbles: true })
    )
    await promisesSettled()
    const id = inputs()
      .flatMap((input) => input.events)
      .find((event) => event.t === 'copy')?.id
    const answer = (message: Record<string, unknown>) => {
      const bytes = encodeCbor({ kind: 'clipboard', id, ...message })
      for (const stream of streams)
        stream.onFrame({ type: 'data', sequence: '1', bytes } as unknown as DevStreamFrame)
    }
    answer({ text: 'first ', more: true })
    answer({ text: 'second' })
    await until(() => written.length === 1, 'the copied text')
    expect(written).toEqual(['first second'])
    write.mockRestore()

    // What the page copies by itself goes to the clipboard as well.
    const wrote = spyOn(navigator.clipboard, 'writeText').mockImplementation(async () => {})
    answer({ kind: 'copied', id: 1, text: 'from ', more: true })
    answer({ kind: 'copied', id: 1, text: 'the page' })
    await until(() => wrote.mock.calls.length === 1, 'the page copy')
    expect(wrote.mock.calls[0]).toEqual(['from the page'])
    wrote.mockRestore()

    // An input method composes in the page: its keys are its own, its text is typed when done.
    const before = inputs().length
    keys.dispatchEvent(new KeyboardEvent('keydown', { key: 'Dead', code: 'Quote', bubbles: true }))
    const compose = (type: string, data: string) =>
      keys.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { data }))
    compose('compositionupdate', '´')
    compose('compositionend', 'é')
    await promisesSettled()
    const typed = () =>
      inputs()
        .slice(before)
        .flatMap((input) => input.events)
    expect(typed()).toEqual([
      { t: 'compose', text: '´' },
      { t: 'text', text: 'é' },
    ])

    // The keyboard stays with the page while its suggestions are open; arrows and Enter pick one.
    answer({
      kind: 'suggest',
      id: 'p4',
      rect: { x: 0, y: 0, width: 10, height: 10 },
      options: [
        { value: 'apple', label: '' },
        { value: 'pear', label: '' },
      ],
    })
    await until(() => container.querySelectorAll('[role="option"]').length === 2, 'the list')
    for (const key of ['ArrowDown', 'ArrowDown', 'Enter']) {
      keys.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
      await promisesSettled()
    }
    expect(typed().slice(2)).toEqual([{ t: 'popup', id: 'p4', choice: { index: 1 } }])
    expect(container.querySelector('[role="option"]')).toBeNull()

    answer({ kind: 'sign-in', id: 's1', origin: 'https://staff.test', wrong: false })
    await until(() => container.querySelector('[type="password"]') !== null, 'the sign-in form')
    for (const [type, value] of [
      ['text', 'me'],
      ['password', 'secret'],
    ]) {
      const input = container.querySelector<HTMLInputElement>(
        `.dev-browser__sign-in [type="${type}"]`
      )!
      input.value = value!
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }
    await promisesSettled()
    container
      .querySelector('.dev-browser__sign-in form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await promisesSettled()
    expect(typed().at(-1)).toEqual({
      t: 'sign-in',
      id: 's1',
      username: 'me',
      password: 'secret',
    } as never)
    expect(container.querySelector('[type="password"]')).toBeNull()
    dispose()
  })
})

describe('Browser pane open requests', () => {
  test('a page asked for from outside opens in the active lane, once per request', async () => {
    const { runtime, navigations } = fakeRuntime()
    const [request, setRequest] = createSignal<{ url: string; seq: number }>({
      url: 'https://claude.ai/design/p',
      seq: 1,
    })
    const context = (): DevUtilityContext => ({
      view: 'workspace',
      runtime,
      scope: SCOPE,
      projectId: 'adea:design',
      runtimeSessionId: 'session-1',
      sessionGeneration: 1,
      revision: 1,
    })
    const container = document.createElement('div')
    document.body.appendChild(container)
    const dispose = render(
      () => (
        <Loading fallback={null}>
          <BrowserPane context={context} openRequest={request} />
        </Loading>
      ),
      container
    )
    await until(() => navigations.length === 1, 'the requested page')
    expect(navigations).toEqual(['https://claude.ai/design/p'])
    await promisesSettled()
    expect(navigations).toHaveLength(1)
    // The same canvas picked again is a new request and opens again.
    setRequest({ url: 'https://claude.ai/design/p', seq: 2 })
    await until(() => navigations.length === 2, 'the page opened again')
    dispose()
  })
})
