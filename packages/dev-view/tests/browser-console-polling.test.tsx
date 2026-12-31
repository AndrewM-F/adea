// The console tool reads its lane's diagnostics while it is open and the page is visible. Each read
// takes only the rows the host added (diagnostics-tail.ts); a hidden page reads nothing until it
// shows again, then takes the rows it missed. The DOM is registered before the components load, as
// in the other pane tests.
import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, Loading } = await import('solid-js')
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

// The poll's interval runs on a fake clock, so a test moves through it instead of waiting for it.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

const settle = () => jest.advanceTimersByTimeAsync(5)

const until = async (predicate: () => boolean) => {
  const expires = performance.now() + 2_500
  while (!predicate() && performance.now() < expires) await settle()
  expect(predicate()).toBe(true)
}

/**
 * The lane's ring as the host keeps it: ids count up for every row, the oldest rows go first once
 * the ring is full, and a cursor is a position in the rows the ring holds now.
 */
function hostRing(initial: number, capacity = 2000, named = false, level = 'info') {
  let ordinal = 0
  // The ring's epoch (adea#366), sent only by a host that names its ring.
  let ring = 1
  let label = 'row'
  const entries: Array<{ id: string; level: string; category: string; message: string }> = []
  const ringName = () => (named ? { epoch: `ring-${ring}` } : {})
  const append = (count: number) => {
    for (let index = 0; index < count; index += 1) {
      ordinal += 1
      entries.push({
        id: `diag-${ordinal}`,
        level,
        category: 'console',
        message: `${label} ${ordinal}`,
      })
      if (entries.length > capacity) entries.splice(0, entries.length - capacity)
    }
  }
  append(initial)
  return {
    append,
    /** The host builds the lane's ring again: ids and positions start over, as does the epoch. */
    rebuild(count: number, nextLabel: string) {
      ring += 1
      ordinal = 0
      label = nextLabel
      entries.length = 0
      append(count)
    },
    page(cursor: string | undefined, limit = 500) {
      const offset = cursor ? Number.parseInt(cursor, 10) || 0 : 0
      if (offset >= entries.length) return { items: [], ...ringName() }
      const pageSize = Math.min(Math.max(limit, 1), 500)
      const items = entries.slice(offset, offset + pageSize)
      return offset + pageSize < entries.length
        ? { items, nextCursor: String(offset + pageSize), ...ringName() }
        : { items, ...ringName() }
    },
  }
}

function fakeRuntime(
  ring: ReturnType<typeof hostRing>,
  beforeDiagnosticsReply?: (
    cursor: string | undefined,
    page: ReturnType<ReturnType<typeof hostRing>['page']>
  ) => Promise<void> | undefined,
  observedLanes?: readonly unknown[]
) {
  const commands: DevCommand[] = []
  const lane = {
    id: 'lane-1',
    scope: SCOPE,
    runtimeSessionId: 'session-1',
    kind: 'task_owned',
    state: 'ready',
    generation: 1,
    automationOwner: 'agent',
    profileId: 'profile-000000000000000000',
  }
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
          return ok({ items: observedLanes ?? [lane] })
        case 'dev.browser.attach':
        case 'dev.browser.input':
          return ok({ id: `grant-${command.requestId}`, expiresAt: '2099-01-01T00:00:00Z' })
        case 'dev.browser.diagnostics': {
          const body = command.body as { cursor?: string; limit?: number }
          const page = ring.page(body.cursor, body.limit)
          await beforeDiagnosticsReply?.(body.cursor, page)
          return ok(page)
        }
        default:
          return ok({ items: [] })
      }
    },
  } as unknown as DevRuntimeService
  return { runtime, commands }
}

/** Opens the console tool from the More menu, the way a person does. */
async function openConsole(container: HTMLElement) {
  const trigger = container.querySelector('[aria-label="More browser actions"]') as HTMLElement
  trigger.click()
  for (let tick = 0; tick < 3; tick += 1) await settle()
  const entry = [...document.querySelectorAll('[role="menuitem"]')].find(
    (element) => element.textContent?.trim() === 'Open DevTools'
  ) as HTMLElement | undefined
  if (!entry) throw new Error('no Open DevTools in the More menu')
  entry.click()
  for (let tick = 0; tick < 3; tick += 1) await settle()
}

/** Makes the document hidden (or visible again) and tells the listeners so. */
function setPageHidden(hidden: boolean) {
  const state = hidden ? 'hidden' : 'visible'
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
  document.dispatchEvent(new Event('visibilitychange'))
}

function mountPane(runtime: DevRuntimeService, visible?: () => boolean) {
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
        <BrowserPane context={context} {...(visible ? { visible } : {})} />
      </Loading>
    ),
    container
  )
  return { container, dispose }
}

describe('console tool reads its lane diagnostics while it is shown', () => {
  test('an open console takes the rows added since its last read, and shows the newest', async () => {
    const ring = hostRing(3)
    const { runtime, commands } = fakeRuntime(ring)
    const { container, dispose } = mountPane(runtime)
    for (let tick = 0; tick < 5; tick += 1) await settle()
    await openConsole(container)
    const reads = () =>
      commands.filter((command) => command.operation === 'dev.browser.diagnostics')
    const baseline = reads().length
    ring.append(2)
    // The next interval tick (1.5 s) reads from the newest row taken, which comes back first.
    await jest.advanceTimersByTimeAsync(1_700)
    expect(reads().length).toBeGreaterThan(baseline)
    const lastRead = reads().at(-1)
    expect((lastRead?.body as { cursor?: string } | undefined)?.cursor).toBe('2')
    const shown = [...container.querySelectorAll('.dev-browser__diagnostic')].map(
      (row) => row.textContent ?? ''
    )
    expect(shown.at(-1)).toContain('row 5')
    expect(shown).toHaveLength(5)
    dispose()
  })

  test('an error says so in words, not only in red', async () => {
    const ring = hostRing(1, 2000, false, 'error')
    const { runtime } = fakeRuntime(ring)
    const { container, dispose } = mountPane(runtime)
    for (let tick = 0; tick < 5; tick += 1) await settle()
    await openConsole(container)
    expect(container.querySelector('.dev-browser__diagnostic')?.textContent).toBe(
      'console errorrow 1'
    )
    dispose()
  })

  test('a superseded full-ring read does not roll back the next poll cursor', async () => {
    const ring = hostRing(2_000)
    const olderReply = Promise.withResolvers<void>()
    let olderPageWaiting = false
    const { runtime, commands } = fakeRuntime(ring, (cursor, page) => {
      if (cursor === '1500' && page.items.at(-1)?.id === 'diag-2005') {
        olderPageWaiting = true
        return olderReply.promise
      }
      return undefined
    })
    const { container, dispose } = mountPane(runtime)
    const diagnosticsReads = () =>
      commands.filter((command) => command.operation === 'dev.browser.diagnostics')
    const lastShown = () =>
      [...container.querySelectorAll('.dev-browser__diagnostic')].at(-1)?.textContent
    try {
      for (let tick = 0; tick < 5; tick += 1) await settle()
      await openConsole(container)
      await until(() => lastShown()?.includes('row 2000') === true)

      ring.append(5)
      await until(() => olderPageWaiting)
      ring.append(10)
      await until(() => lastShown()?.includes('row 2015') === true)

      olderReply.resolve()
      for (let tick = 0; tick < 3; tick += 1) await settle()
      const baseline = diagnosticsReads().length
      await until(() => diagnosticsReads().length > baseline)
      for (let tick = 0; tick < 3; tick += 1) await settle()
      expect(lastShown()).toContain('row 2015')
      expect(
        diagnosticsReads()
          .slice(baseline)
          .map(({ body }) => (body as { cursor?: string }).cursor)
      ).toEqual(['1999'])
    } finally {
      olderReply.resolve()
      dispose()
    }
  })

  test('a hidden page reads nothing, and shows the rows it missed once visible again', async () => {
    const ring = hostRing(3)
    const { runtime, commands } = fakeRuntime(ring)
    const { container, dispose } = mountPane(runtime)
    for (let tick = 0; tick < 5; tick += 1) await settle()
    await openConsole(container)
    const reads = () =>
      commands.filter((command) => command.operation === 'dev.browser.diagnostics')
    setPageHidden(true)
    for (let tick = 0; tick < 3; tick += 1) await settle()
    const whileHidden = reads().length
    ring.append(2)
    await jest.advanceTimersByTimeAsync(1_700)
    expect(reads().length).toBe(whileHidden)
    setPageHidden(false)
    await jest.advanceTimersByTimeAsync(1_700)
    expect(reads().length).toBeGreaterThan(whileHidden)
    const shown = [...container.querySelectorAll('.dev-browser__diagnostic')].map(
      (row) => row.textContent ?? ''
    )
    expect(shown.at(-1)).toContain('row 5')
    dispose()
    setPageHidden(false)
  })
  test('a hidden pane reads nothing, and shows the rows it missed once shown (adea#366)', async () => {
    const ring = hostRing(3)
    const { runtime, commands } = fakeRuntime(ring)
    const [visible, setVisible] = createSignal(true)
    const { container, dispose } = mountPane(runtime, visible)
    try {
      for (let tick = 0; tick < 5; tick += 1) await settle()
      await openConsole(container)
      const reads = () =>
        commands.filter((command) => command.operation === 'dev.browser.diagnostics')
      // Its dev tab is hidden while the page itself stays visible.
      setVisible(false)
      for (let tick = 0; tick < 3; tick += 1) await settle()
      const whileHidden = reads().length
      ring.append(2)
      await jest.advanceTimersByTimeAsync(1_700)
      expect(reads().length).toBe(whileHidden)
      setVisible(true)
      await jest.advanceTimersByTimeAsync(1_700)
      expect(reads().length).toBeGreaterThan(whileHidden)
      const shown = [...container.querySelectorAll('.dev-browser__diagnostic')].map(
        (row) => row.textContent ?? ''
      )
      expect(shown.at(-1)).toContain('row 5')
    } finally {
      dispose()
    }
  })

  test('a ring the host built again shows its own rows, not the old ones (adea#366)', async () => {
    const ring = hostRing(3, 2000, true)
    const { runtime } = fakeRuntime(ring)
    const { container, dispose } = mountPane(runtime)
    const shown = () =>
      [...container.querySelectorAll('.dev-browser__diagnostic')].map(
        (row) => row.textContent ?? ''
      )
    try {
      for (let tick = 0; tick < 5; tick += 1) await settle()
      await openConsole(container)
      await until(() => shown().at(-1)?.includes('row 3') === true)
      // Same lane and generation, ids restart: diag-3 is at position 2 again, in another ring.
      ring.rebuild(4, 'rebuilt')
      await until(() => shown().at(-1)?.includes('rebuilt 4') === true)
      expect(shown()).toHaveLength(4)
      expect(shown().every((row) => row.includes('rebuilt'))).toBe(true)
    } finally {
      dispose()
    }
  })

  test('an unchanged poll does not rescan lanes, reproject rows, or skip the next update', async () => {
    const ring = hostRing(2_200)
    const reads = new Map<string, number>()
    const observe = (id: string, lane: Record<string, unknown>) =>
      new Proxy(lane, {
        get(target, property, receiver) {
          reads.set(id, (reads.get(id) ?? 0) + 1)
          return Reflect.get(target, property, receiver)
        },
      })
    const laneBase = {
      scope: SCOPE,
      runtimeSessionId: 'session-1',
      kind: 'task_owned',
      state: 'ready',
      generation: 1,
      automationOwner: 'agent',
      profileId: 'profile-000000000000000000',
    }
    const active = observe('active', { ...laneBase, id: 'lane-1' })
    const inactive = Array.from({ length: 6 }, (_, index) =>
      observe(`inactive-${index}`, { ...laneBase, id: `lane-inactive-${index}` })
    )
    const { runtime, commands } = fakeRuntime(ring, undefined, [active, ...inactive])
    const { container, dispose } = mountPane(runtime)
    const diagnosticsReads = () =>
      commands.filter((command) => command.operation === 'dev.browser.diagnostics').length
    const shown = () =>
      [...container.querySelectorAll('.dev-browser__diagnostic')].map(
        (row) => row.textContent ?? ''
      )
    try {
      for (let tick = 0; tick < 5; tick += 1) await settle()
      await openConsole(container)
      await until(() => shown().at(-1)?.includes('row 2200') === true)
      const beforeRows = [...container.querySelectorAll('.dev-browser__diagnostic')]
      expect(beforeRows).toHaveLength(200)
      expect(shown().at(-1)).toContain('row 2200')

      // An unchanged poll still reads one row on cadence, but the pane keeps its list and
      // never scans the other lanes to find the active one.
      reads.clear()
      const baseline = diagnosticsReads()
      await jest.advanceTimersByTimeAsync(1_700)
      await until(() => diagnosticsReads() > baseline)
      for (let tick = 0; tick < 3; tick += 1) await settle()
      expect(diagnosticsReads()).toBe(baseline + 1)
      expect([...reads.keys()].filter((id) => id.startsWith('inactive-'))).toEqual([])
      expect(reads.get('active') ?? 0).toBeLessThanOrEqual(24)
      const afterRows = [...container.querySelectorAll('.dev-browser__diagnostic')]
      expect(afterRows).toHaveLength(200)
      afterRows.forEach((row, index) => expect(row).toBe(beforeRows[index]))
      expect(shown().at(-1)).toContain('row 2200')

      // A real update still lands: the oldest row leaves and the new one is rendered.
      ring.append(1)
      await until(() => shown().at(-1)?.includes('row 2201') === true)
      expect(shown()).toHaveLength(200)
      expect(shown()[0]).toContain('row 2002')
      expect(shown()[0]).not.toContain('row 2001')
    } finally {
      dispose()
    }
  })
})
