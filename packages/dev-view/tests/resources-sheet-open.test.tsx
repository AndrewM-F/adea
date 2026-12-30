// Mac check of !885: Runtime resources opened a second or two after the click, while the host
// waited for the pane's chunk. The sheet now opens at once on its pending shape, and the pane takes
// that panel's place without fading in again. The DOM is registered before the components load.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { ResourcesSheet } = await import('../src/resources/resources-sheet')
const { FALLBACK_PREFERENCES } = await import('../src/resources/resources-view-model')
type Runtime = import('../src/platform').DevRuntimeService

afterAll(() => GlobalRegistrator.unregister())
const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 4_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`never saw ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const pending = () => document.querySelector('[data-resources-pending]')

test('the sheet shows its skeleton at once, then the pane without a second open', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  disposers.push(render(() => <ResourcesSheet onClose={() => {}} />, host))
  await waitFor(() => pending() !== null, 'the pending skeleton')
  expect(pending()?.querySelector('[role="status"]')?.getAttribute('aria-label')).toBe(
    'Loading runtime resources'
  )
  // No caption while it loads.
  expect(pending()?.textContent?.trim()).toBe('')
  await waitFor(
    () => document.querySelector('[role="region"][aria-label="Runtime resources"]') !== null,
    'the pane'
  )
  expect(pending()).toBeNull()
  expect(
    document.querySelector('[data-resources-sheet]')?.hasAttribute('data-replaces-pending')
  ).toBe(true)
})

const opener = () => document.querySelector<HTMLElement>('[data-opens="cleanup"]')
const back = () => document.querySelector<HTMLElement>('.dev-resources__view-header button')

test('opening and closing a view of the sheet takes the keyboard with it', async () => {
  const snapshot = {
    processes: [],
    ports: [],
    metrics: [],
    retainedData: [],
    observedAt: new Date(0).toISOString(),
  }
  const runtime = {
    state: () => ({ status: 'ready' }),
    preferenceScope: () => ({ accountId: 'a', workspaceId: 'w', runtimeNodeId: 'n' }),
    execute: async (command: { operation: string }) =>
      command.operation === 'dev.resources.snapshot'
        ? { ok: true, value: snapshot }
        : { ok: false, error: { code: 'unavailable' } },
    subscribe: () => () => undefined,
  }
  const host = document.createElement('div')
  document.body.append(host)
  type SheetRuntime = NonNullable<Parameters<typeof ResourcesSheet>[0]['runtime']>
  disposers.push(
    render(
      () => <ResourcesSheet runtime={runtime as unknown as SheetRuntime} onClose={() => {}} />,
      host
    )
  )
  await waitFor(() => opener() !== null, 'the clean-up button')
  opener()!.focus()
  opener()!.click()
  await waitFor(() => back() !== null, 'the clean-up view')
  expect(document.activeElement === back()).toBe(true)
  back()!.click()
  await waitFor(() => back() === null, 'the main view')
  expect(document.activeElement === opener()).toBe(true)
})

// Each finished agent session is a row, so after about a hundred the default page of 100 held
// nothing else and Agents & usage lost its other providers.
test('the pane asks for more usage rows than one default page', async () => {
  const bodies: Record<string, unknown>[] = []
  const runtime = {
    state: () => ({ status: 'ready' }),
    preferenceScope: () => ({
      accountId: '00000000-0000-4000-8000-000000000001',
      workspaceId: '00000000-0000-4000-8000-000000000002',
      runtimeNodeId: '00000000-0000-4000-8000-000000000003',
    }),
    execute: async (command: { operation: string; body: Record<string, unknown> }) => {
      if (command.operation === 'dev.resources.usage') bodies.push(command.body)
      return { ok: false, error: { code: 'unavailable', message: 'not in this test' } }
    },
  } as unknown as DevRuntimeService
  const host = document.createElement('div')
  document.body.append(host)
  disposers.push(render(() => <ResourcesSheet runtime={runtime} onClose={() => {}} />, host))
  await waitFor(() => bodies.length > 0, 'the usage read')
  expect(bodies[0]).toEqual({ limit: 500 })
})

const observedAt = new Date(600_000).toISOString()
const scope = { workspaceId: 'ws', userId: 'u', deviceId: 'd', runtimeNodeId: 'n' }

/** A ready runtime that answers from `answers`; an operation without one is refused. */
function runtimeWith(
  answers: Record<string, (body: Record<string, unknown>) => unknown>,
  asked: string[] = []
): Runtime {
  return {
    state: () => ({ status: 'ready' }),
    preferenceScope: () => scope,
    execute: async (command: { operation: string; body: Record<string, unknown> }) => {
      asked.push(command.operation)
      const answer = answers[command.operation]?.(command.body)
      return answer === undefined
        ? { ok: false, error: { code: 'invalid_state', message: 'refused', retryable: false } }
        : { ok: true, value: answer }
    },
  } as never
}

const snapshotWith = (worktreeId: string) => () => ({
  processes: [
    {
      id: 'p-1',
      scope,
      ownerKind: 'server',
      ownerId: 'web',
      pid: 4000,
      startIdentity: 'start',
      executableIdentity: '/bin/node',
      generation: 1,
      state: 'running',
      worktreeId,
    },
  ],
  ports: [],
  metrics: [],
  retainedData: [],
  observedAt,
})
const listed = (id: string) => ({ id, kind: 'managed', provenance: 'adea', branchRef: id })
const open = (runtime: Runtime) => {
  const host = document.createElement('div')
  document.body.append(host)
  disposers.push(render(() => <ResourcesSheet runtime={runtime} onClose={() => {}} />, host))
}
const measured = (worktreeId: string) => ({
  worktreeId,
  state: 'measured',
  sourceBytes: String(1024 * 1024),
  buildBytes: '0',
})
const button = (name: string) =>
  [...document.querySelectorAll('button')].find((each) => each.textContent?.trim() === name)!
const text = () => document.body.textContent ?? ''

test('a server is not called orphaned when the worktree list could not be read', async () => {
  const asked: string[] = []
  open(runtimeWith({ 'dev.resources.snapshot': snapshotWith('wt-live') }, asked))
  await waitFor(() => text().includes('Server · web'), 'the server')
  expect(text()).not.toContain('orphaned')
  expect(text()).not.toContain('can be cleaned up')
  // The list that failed is asked for once per sample, not over and over.
  expect(asked.filter((name) => name === 'dev.worktree.list').length).toBeLessThanOrEqual(2)
})

test('a worktree on a later page or made after the sheet opened is found', async () => {
  let made = false
  const pages: (string | undefined)[] = []
  open(
    runtimeWith({
      'dev.resources.snapshot': snapshotWith('wt-late'),
      'dev.worktree.list': (body) => {
        pages.push(body.cursor as string | undefined)
        if (body.cursor === undefined) {
          const page = { items: [listed('wt-1')], ...(made ? { nextCursor: 'two' } : {}) }
          made = true
          return page
        }
        return { items: [listed('wt-late')] }
      },
    })
  )
  await waitFor(() => text().includes('Server · web'), 'the server')
  expect(text()).not.toContain('orphaned')
  await waitFor(() => text().includes('wt-late'), 'its worktree')
  expect(pages).toEqual([undefined, undefined, 'two'])
  expect(text()).not.toContain('can be cleaned up')
})

test('a server whose worktree really is gone is offered', async () => {
  open(
    runtimeWith({
      'dev.resources.snapshot': snapshotWith('wt-gone'),
      'dev.worktree.list': () => ({ items: [listed('wt-1')] }),
    })
  )
  await waitFor(() => text().includes('1 thing can be cleaned up'), 'the clean-up banner')
  expect(text()).toContain('orphaned')
})

test('one sample that fails does not empty the sheet', async () => {
  let reads = 0
  open(
    runtimeWith({
      'dev.resources.snapshot': () => (++reads === 1 ? snapshotWith('wt-1')() : undefined),
      'dev.worktree.list': () => ({ items: [listed('wt-1')] }),
    })
  )
  await waitFor(() => text().includes('Server · web'), 'the server')
  document.querySelector<HTMLButtonElement>('[aria-label="Refresh resources"]')!.click()
  await waitFor(() => reads === 2, 'the second sample')
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(text()).toContain('Server · web')
})

const server = (id: string, port: number) => ({
  id,
  observationGeneration: 1,
  pid: port,
  startIdentity: 'start',
  executableIdentity: '/bin/node',
  label: id,
  attribution: { kind: 'unknown' },
  listeningPorts: [port],
  childCount: 0,
  residentHistory: [],
  protection: 'none',
  stoppable: true,
  observedAt,
})

test('the port of a server in an ADEA terminal is counted as ADEA', async () => {
  open(
    runtimeWith({
      'dev.resources.snapshot': () => ({
        ...snapshotWith('wt-1')(),
        foreign: [
          { ...server('vite', 5173), attribution: { kind: 'adea_terminal' }, adeaTerminal: true },
          server('postgres', 5432),
        ],
      }),
      'dev.worktree.list': () => ({ items: [listed('wt-1')] }),
    })
  )
  await waitFor(() => text().includes('postgres'), 'the servers')
  expect(text()).toContain('1 ADEA · 1 other')
})

test('servers with the same name can be told apart in the clean-up review', async () => {
  open(
    runtimeWith({
      'dev.resources.snapshot': () => ({
        ...snapshotWith('wt-1')(),
        foreign: [
          { ...server('one', 5173), label: 'node', residentBytes: String(300 * 1024 * 1024) },
          { ...server('two', 5174), label: 'node' },
        ],
      }),
      'dev.worktree.list': () => ({ items: [listed('wt-1')] }),
    })
  )
  await waitFor(() => text().includes(':5174'), 'the servers')
  button('Clean up').click()
  await waitFor(() => text().includes('Nothing runs until you confirm.'), 'the review')
  expect(text()).toContain('Holding a port · :5173 · 300 MB')
  expect(text()).toContain('Holding a port · :5174')
})

test('each view of the sheet opens at its top, and the list keeps its place', async () => {
  open(
    runtimeWith({
      'dev.resources.snapshot': snapshotWith('wt-1'),
      'dev.worktree.list': () => ({ items: [listed('wt-1')] }),
    })
  )
  await waitFor(() => text().includes('Server · web'), 'the server')
  const body = document.querySelector<HTMLElement>('[data-slot="sheet-body"]')!
  body.scrollTop = 400
  button('Clean up').click()
  await waitFor(() => text().includes('Nothing runs until you confirm.'), 'the review')
  expect(body.scrollTop).toBe(0)
  body.scrollTop = 250
  button('Cancel').click()
  await waitFor(() => text().includes('Server · web'), 'the list')
  expect(body.scrollTop).toBe(400)
})

const storedSettings = (version: number, preferences: object) => ({ ...preferences, version })
/** A runtime that stores settings the way the host does: a stale version is refused. */
function settingsRuntime(hold: () => Promise<void> = async () => {}) {
  const stored = { value: storedSettings(1, FALLBACK_PREFERENCES) }
  const saves: number[] = []
  const answers = runtimeWith({
    'dev.resources.snapshot': snapshotWith('wt-1'),
    'dev.worktree.list': () => ({ items: [listed('wt-1')] }),
    'dev.resources.preferences': () => stored.value,
  })
  const runtime = {
    ...answers,
    execute: async (command: { operation: string; body: Record<string, unknown> }) => {
      if (command.operation !== 'dev.resources.preferencesUpdate')
        return answers.execute(command as never)
      saves.push(command.body.expectedVersion as number)
      await hold()
      if (command.body.expectedVersion !== stored.value.version)
        return { ok: false, error: { code: 'stale_version', message: 'stale', retryable: false } }
      stored.value = storedSettings(stored.value.version + 1, command.body.preferences as object)
      return { ok: true, value: stored.value }
    },
  } as never as Runtime
  const names = () =>
    (stored.value as unknown as { protectedExecutables: string[] }).protectedExecutables
  return { runtime, saves, names }
}
const openSettings = async () => {
  await waitFor(() => text().includes('Server · web'), 'the server')
  document.querySelector<HTMLButtonElement>('[aria-label="Resource settings"]')!.click()
  await waitFor(() => text().includes('Protected processes'), 'the settings')
}
const unprotect = async (name: string) => {
  const label = `[aria-label="Stop protecting ${name}"]`
  await waitFor(
    () => document.querySelector<HTMLButtonElement>(label)?.disabled === false,
    `the ${name} chip`
  )
  document.querySelector<HTMLButtonElement>(label)!.click()
  await waitFor(() => document.querySelector(label) === null, `${name} to go`)
}

test('a setting changed just before the sheet closes is saved', async () => {
  const { runtime, names } = settingsRuntime()
  open(runtime)
  await openSettings()
  await unprotect('ollama')
  disposers.splice(0).forEach((dispose) => dispose())
  await waitFor(() => !names().includes('ollama'), 'the saved setting')
})

test('a setting changed while another is being saved is kept', async () => {
  const held = Promise.withResolvers<void>()
  const { runtime, saves, names } = settingsRuntime(() => held.promise)
  open(runtime)
  await openSettings()
  await unprotect('ollama')
  await waitFor(() => saves.length === 1, 'the first save')
  await unprotect('mysqld')
  await new Promise((resolve) => setTimeout(resolve, 450))
  held.resolve()
  await waitFor(() => !names().includes('mysqld'), 'the second setting')
  expect(names()).not.toContain('ollama')
  expect(saves).toEqual([1, 2])
  expect(document.querySelector('[aria-label="Stop protecting mysqld"]')).toBeNull()
})

const sizes = () => text().match(/1\.0 MB source/g)?.length ?? 0

test('Storage asks again after a failed read and for a worktree made later', async () => {
  const answers: (() => unknown)[] = [
    () => undefined,
    () => ({ items: [measured('wt-1')] }),
    () => undefined,
    () => ({ items: [measured('wt-1'), measured('wt-2')] }),
  ]
  let reads = 0
  let made = false
  open(
    runtimeWith({
      'dev.resources.preferences': () => ({
        ...FALLBACK_PREFERENCES,
        version: 1,
        sampling: { ...FALLBACK_PREFERENCES.sampling, visibleSeconds: 2 },
      }),
      'dev.resources.snapshot': () => snapshotWith(made ? 'wt-2' : 'wt-1')(),
      'dev.worktree.list': () => ({
        items: [listed('wt-1'), ...(made ? [listed('wt-2')] : [])],
      }),
      'dev.resources.worktreeStorage': () => answers[Math.min(reads++, answers.length - 1)]!(),
    })
  )
  await waitFor(() => text().includes('Server · web'), 'the server')
  const tab = [...document.querySelectorAll<HTMLElement>('[role="tab"]')].find((candidate) =>
    candidate.textContent?.includes('Storage')
  )!
  tab.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
  tab.click()
  await waitFor(() => text().includes('sizes are not available'), 'the failed read')
  await waitFor(() => sizes() === 1, 'the first size')
  made = true
  document.querySelector<HTMLButtonElement>('[aria-label="Refresh resources"]')!.click()
  await waitFor(() => reads === 3 && text().includes('wt-2'), 'the second failed read')
  expect(sizes()).toBe(1)
  await waitFor(() => sizes() === 2, 'the later size')
}, 15_000)

const usageRow = (quantity: string, expiresInMs: number) => ({
  id: 'u-1',
  ownerId: 'usage:ccusage',
  provider: 'ccusage:claude',
  source: 'local_transcript_estimate',
  observedAt: new Date().toISOString(),
  capturedAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
  quantity,
  unit: 'tokens',
  confidence: 'estimated',
})
const usageTab = () =>
  [...document.querySelectorAll<HTMLElement>('[role="tab"]')].find((item) =>
    item.textContent?.includes('Agents & usage')
  )
const showUsage = async () => {
  await waitFor(() => usageTab() !== undefined, 'the tabs')
  usageTab()!.click()
  await waitFor(() => text().includes('tokens'), 'the usage row')
}

test('figures read while current are not called stale because the tab opened later', async () => {
  open(
    runtimeWith({
      'dev.resources.snapshot': snapshotWith('wt-1'),
      'dev.resources.usage': () => ({ items: [usageRow('100', 1_000)] }),
    })
  )
  await waitFor(() => text().includes('Server · web'), 'the server')
  await new Promise((resolve) => setTimeout(resolve, 1_100))
  await showUsage()
  expect(text()).not.toContain('Stale')
})

test('figures the host was still refreshing are read again while the tab shows them', async () => {
  let reads = 0
  open(
    runtimeWith({
      'dev.resources.snapshot': snapshotWith('wt-1'),
      'dev.resources.usage': () => {
        reads += 1
        if (reads === 2) return undefined
        return { items: [reads === 1 ? usageRow('100', -1_000) : usageRow('200', 300_000)] }
      },
    })
  )
  await showUsage()
  expect(text()).toContain('Stale')
  // A read that fails keeps the row; the next one brings the new figure.
  await waitFor(() => reads === 2, 'the second read')
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(text()).toContain('100')
  await waitFor(() => text().includes('200'), 'the new figure')
  expect(text()).not.toContain('Stale')
  // Current now: not asked for again.
  const settled = reads
  await new Promise((resolve) => setTimeout(resolve, 2_300))
  expect(reads).toBe(settled)
}, 15_000)

const metricPoint = (at: number, residentBytes: number) => ({
  ownerId: 'p-1',
  processRecordId: 'p-1',
  generation: 1,
  residentBytes: String(residentBytes),
  observedAt: new Date(at).toISOString(),
  confidence: 'measured' as const,
})

test('the sheet asks for a metrics delta after its first snapshot and merges the reply', async () => {
  const bodies: Record<string, unknown>[] = []
  const initial = {
    ...snapshotWith('wt-1')(),
    metricsEpoch: 'epoch-1',
    observedAt: new Date(2_000).toISOString(),
    metrics: [metricPoint(1_000, 1024)],
  }
  let reads = 0
  open(
    runtimeWith(
      {
        'dev.resources.snapshot': (body) => {
          bodies.push(body)
          reads += 1
          if (reads === 1) return initial
          return {
            ...initial,
            observedAt: new Date(4_000).toISOString(),
            // Boundary duplicate at the cursor plus the new point.
            metrics: [metricPoint(1_000, 1024), metricPoint(3_000, 2048)],
          }
        },
        'dev.worktree.list': () => ({ items: [listed('wt-1')] }),
      },
      []
    )
  )
  await waitFor(() => text().includes('Server · web'), 'the server')
  expect(bodies).toEqual([{}])
  expect(text()).toContain('1 KB')
  document.querySelector<HTMLButtonElement>('[aria-label="Refresh resources"]')!.click()
  await waitFor(() => reads === 2, 'the delta read')
  expect(bodies[1]).toEqual({
    metricsSince: initial.metrics[0]!.observedAt,
    metricsEpoch: 'epoch-1',
  })
  await waitFor(() => text().includes('2 KB'), 'the merged metric')
})

test('a host that rejects the delta fields is retried with a full snapshot', async () => {
  const bodies: Record<string, unknown>[] = []
  const initial = {
    ...snapshotWith('wt-1')(),
    metricsEpoch: 'epoch-1',
    observedAt: new Date(2_000).toISOString(),
    metrics: [metricPoint(1_000, 1024)],
  }
  const updated = {
    ...initial,
    observedAt: new Date(4_000).toISOString(),
    metrics: [metricPoint(1_000, 1024), metricPoint(3_000, 2048)],
  }
  let fullReads = 0
  const runtime = {
    state: () => ({ status: 'ready' }),
    preferenceScope: () => scope,
    execute: async (command: { operation: string; body: Record<string, unknown> }) => {
      if (command.operation === 'dev.resources.snapshot') {
        bodies.push(command.body)
        if (command.body.metricsSince !== undefined) {
          return {
            ok: false,
            error: {
              code: 'invalid_state',
              message: 'command.body.metricsSince: unknown key',
              retryable: false,
            },
          }
        }
        fullReads += 1
        return { ok: true, value: fullReads === 1 ? initial : updated }
      }
      if (command.operation === 'dev.worktree.list')
        return { ok: true, value: { items: [listed('wt-1')] } }
      return {
        ok: false,
        error: { code: 'invalid_state', message: 'refused', retryable: false },
      }
    },
  } as unknown as Runtime
  open(runtime)
  await waitFor(() => text().includes('Server · web'), 'the server')
  document.querySelector<HTMLButtonElement>('[aria-label="Refresh resources"]')!.click()
  await waitFor(() => bodies.length === 3, 'the full fallback read')
  expect(bodies[1]?.metricsSince).toBe(initial.metrics[0]!.observedAt)
  expect(bodies[2]).toEqual({})
  await waitFor(() => text().includes('2 KB'), 'the fallback metric')
  // The rejected delta is remembered: the next refresh stays on full snapshots.
  document.querySelector<HTMLButtonElement>('[aria-label="Refresh resources"]')!.click()
  await waitFor(() => bodies.length === 4, 'the next full read')
  expect(bodies[3]).toEqual({})
})
