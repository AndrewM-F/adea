// Agent view's Synced section, driven through a fake library the way a person uses it: tabs with
// counts, rows with who wrote them, a preview that opens from sealed copies, a download, and a
// plain note for each state the log can be in. The DOM is registered before the component loads
// because Solid's browser build decides what it is when it is imported.
import { afterAll, afterEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RelayMachine } from '@adea-ai/api-client/relay-machines'
import type {
  SyncedContent,
  SyncedItem,
  SyncedLibrary,
  SyncedSnapshot,
} from '@adea-ai/api-client/synced-library'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { SyncedSurface } = await import('../../src/synced-surface')
const { SyncedUnavailableError } = await import('../../src/synced-bridge')
const { clearRecordedToasts, recordedToasts } = await import('./toast-recorder')

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  clearRecordedToasts()
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`the section never showed ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const text = () => document.body.textContent ?? ''
/** The list's loading skeleton, found by its status name. */
const openingItems = () =>
  document.querySelector('[role="status"][aria-label="Opening synced items"]')
/** The log's conditions over a shown list are toasts, never a bar above the list. */
const toasted = (title: string, tone?: string) =>
  recordedToasts.find((entry) => entry.title === title && (!tone || entry.tone === tone))
const button = (label: string) =>
  [...document.querySelectorAll('button')].find((node) => node.textContent?.includes(label))

function deferred<T>() {
  const gate: { promise?: Promise<T>; resolve: (value: T) => void } = { resolve: () => undefined }
  gate.promise = new Promise<T>((done) => {
    gate.resolve = done
  })
  return gate as { promise: Promise<T>; resolve: (value: T) => void }
}

const item = (id: string, over: Partial<SyncedItem> = {}): SyncedItem => ({
  id,
  kind: 'files',
  name: `${id}.md`,
  size: 2100,
  modifiedAt: new Date().toISOString(),
  authorKeyId: 'k-mac',
  conflict: false,
  ...over,
})

const machines: RelayMachine[] = [
  {
    runtimeNodeId: 'n1',
    deviceId: 'rnr_mac',
    name: 'MacBook Pro',
    manager: true,
    state: 'offline',
    lastSeenAt: null,
  },
]

function snapshot(over: Partial<SyncedSnapshot> = {}): SyncedSnapshot {
  return {
    items: [
      item('plan', { folder: 'Plans' }),
      item('plan-copy', { name: 'plan (conflict 2026-11-01).md', conflict: true }),
      item('chat', { kind: 'sessions', name: 'Octy: plan the Q3 launch' }),
      item('mine', { authorKeyId: 'k-me' }),
    ],
    waitingForKey: false,
    rejected: 0,
    lastWrite: { 'k-mac': new Date(Date.now() - 120_000).toISOString() },
    authors: { 'k-mac': { kind: 'device', deviceId: 'rnr_mac' }, 'k-me': { kind: 'session' } },
    selfKeyId: 'k-me',
    usage: { usedBytes: 2.4e9, quotaBytes: 10e9 },
    ...over,
  }
}

function fakeLibrary(
  refresh: () => Promise<SyncedSnapshot>,
  content: SyncedContent = { kind: 'text', text: '## Q3 plan', truncated: false }
) {
  const calls: string[] = []
  const library = {
    async refresh() {
      calls.push('refresh')
      return refresh()
    },
    async open(opened: SyncedItem) {
      calls.push(`open:${opened.id}`)
      return content
    },
    async download(opened: SyncedItem) {
      calls.push(`download:${opened.id}`)
      return new Uint8Array([1, 2, 3])
    },
  } as unknown as SyncedLibrary
  return { library, calls }
}

function mount(
  library: SyncedLibrary | undefined,
  list: readonly RelayMachine[] = machines,
  staleAfterMs?: number
) {
  disposers.push(
    render(
      () => (
        <SyncedSurface
          library={library}
          machines={list}
          refreshMs={3_600_000}
          {...(staleAfterMs === undefined ? {} : { staleAfterMs })}
        />
      ),
      document.body
    )
  )
}

class RequestError extends Error {
  constructor(
    readonly code: string,
    readonly status: number
  ) {
    super(code)
  }
}

function setOnline(online: boolean) {
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => online })
  window.dispatchEvent(new Event(online ? 'online' : 'offline'))
}

describe('Synced section', () => {
  test('updates visible dates and device recency across midnight without refreshing the library', async () => {
    const start = new Date(2026, 0, 2, 23, 58)
    const lastWrite = new Date(2026, 0, 2, 23, 56).toISOString()
    let tick: (() => void) | undefined
    const realSetInterval = globalThis.setInterval
    const timeFormat = spyOn(Date.prototype, 'toLocaleTimeString')
    const timer = spyOn(globalThis, 'setInterval').mockImplementation(
      (callback, delay, ...args) => {
        if (delay === 15_000 && typeof callback === 'function') tick = () => callback(...args)
        return realSetInterval(callback, delay, ...args)
      }
    )
    setSystemTime(start)
    try {
      const fake = fakeLibrary(async () =>
        snapshot({
          items: [item('clock', { modifiedAt: start.toISOString() })],
          lastWrite: { 'k-mac': lastWrite },
        })
      )
      mount(fake.library)
      await waitFor(() => button('clock.md') !== undefined, 'the clock row')
      button('clock.md')!.click()
      await waitFor(() => text().includes('## Q3 plan'), 'the preview')
      expect(text()).toContain('Today, 23:58')
      expect(text()).toContain('Last synced 2 minutes ago')
      expect(tick).toBeDefined()
      const initialTimeFormats = timeFormat.mock.calls.length
      setSystemTime(new Date(2026, 0, 2, 23, 59))
      tick!()
      flush()
      expect(text()).toContain('Last synced 3 minutes ago')
      expect(timeFormat.mock.calls).toHaveLength(initialTimeFormats)
      setSystemTime(new Date(2026, 0, 3, 0, 2))
      tick!()
      flush()
      expect(text()).not.toContain('Today, 23:58')
      expect(text()).toContain('Yesterday')
      expect(text()).toContain('Last synced 6 minutes ago')
      expect(fake.calls.filter((call) => call === 'refresh')).toHaveLength(1)
    } finally {
      timer.mockRestore()
      timeFormat.mockRestore()
      setSystemTime()
    }
  })

  test('groups synced items once while preserving tab counts and rows', async () => {
    let reads = 0
    const kinds = ['files', 'artifacts', 'sessions'] as const
    const entries = Array.from({ length: 48 }, (_, index) => ({
      ...item(`grouped-${index}`),
      get kind() {
        reads++
        return kinds[index % kinds.length]!
      },
    }))
    let current = snapshot({ items: entries })
    mount(fakeLibrary(async () => current).library)
    await waitFor(() => button('grouped-0.md') !== undefined, 'the grouped files')
    const tabs = [...document.querySelectorAll('[role="tab"]')]
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      'Files16',
      'Artifacts16',
      'Session history16',
    ])
    expect(reads).toBeLessThan(130)
    ;(tabs[1] as HTMLButtonElement).click()
    await waitFor(() => button('grouped-1.md') !== undefined, 'the grouped artifacts')
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('true')
    current = snapshot({ items: [item('new-artifact', { kind: 'artifacts' })] })
    button('Refresh')!.click()
    await waitFor(() => button('new-artifact.md') !== undefined, 'the refreshed artifact')
    // No file is left from the folder earlier versions synced, so the Files tab goes.
    expect([...document.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)).toEqual([
      'Artifacts1',
      'Session history0',
    ])
  })

  test('resolves visible authors without rescanning machines and follows machine updates', async () => {
    let reads = 0
    const list = Array.from({ length: 32 }, (_, index) => ({
      runtimeNodeId: `node-${index}`,
      get deviceId() {
        reads++
        return `device-${index}`
      },
      name: `Device ${index}`,
      manager: false,
      state: 'online' as const,
      lastSeenAt: null,
    }))
    const entries = Array.from({ length: 48 }, (_, index) => item(`file-${index}`))
    const initial = snapshot({
      items: entries,
      authors: { 'k-mac': { kind: 'device', deviceId: 'device-31' } },
    })
    const [currentMachines, setMachines] = createSignal<readonly RelayMachine[]>(list)
    const fake = fakeLibrary(async () => initial)
    disposers.push(
      render(
        () => (
          <SyncedSurface
            library={fake.library}
            machines={currentMachines()}
            refreshMs={3_600_000}
          />
        ),
        document.body
      )
    )
    await waitFor(() => button('file-47.md') !== undefined, 'the file rows')
    const row = button('file-47.md')!.closest('tr')!
    expect(row.textContent).toContain('Device 31')
    expect(reads).toBeLessThan(400)
    setMachines([...list.slice(0, 31), { ...list[31]!, name: 'Renamed device' }])
    await waitFor(() => row.textContent?.includes('Renamed device') === true, 'the renamed author')
    expect(row.textContent).toContain('Renamed device')
  })

  test('lists files with counts, who wrote them and a conflict copy, and says every machine is off', async () => {
    mount(fakeLibrary(async () => snapshot()).library)
    await waitFor(() => text().includes('plan.md'), 'the files')
    expect(text()).toContain('Files')
    expect(text()).toContain('Session history')
    const tabs = [...document.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)
    expect(tabs).toEqual(['Files3', 'Artifacts0', 'Session history1'])
    expect(text()).toContain('MacBook Pro')
    expect(text()).toContain('This browser')
    expect(text()).toContain('Conflict copy')
    expect(toasted('Every machine is offline', 'info')?.description).toBe(
      'All machines offline. Items still open.'
    )
    expect(text()).not.toContain('All machines offline. Items still open.')
    expect(text()).toContain('2.4 GB of 10 GB used')
    expect(text()).toContain('End-to-end encrypted. ADEA can’t read it.')
  })

  test('opening a row previews it from the sealed copy, and Download saves the whole item', async () => {
    const fake = fakeLibrary(async () => snapshot())
    mount(fake.library)
    await waitFor(() => button('plan.md') !== undefined, 'the rows')
    button('plan.md')!.click()
    await waitFor(() => text().includes('## Q3 plan'), 'the preview')
    expect(fake.calls).toContain('open:plan')
    const created: Blob[] = []
    const realCreate = URL.createObjectURL
    URL.createObjectURL = (blob) => {
      created.push(blob as Blob)
      return 'blob:test'
    }
    try {
      button('Download')!.click()
      await waitFor(() => fake.calls.includes('download:plan'), 'the download')
      await waitFor(() => created.length === 1, 'the saved file')
      // Saved as an opaque file: never navigated to or rendered by the page.
      expect(created[0]?.type).toBe('application/octet-stream')
    } finally {
      URL.createObjectURL = realCreate
    }
  })

  test('closing an image preview revokes its URL exactly once without writing during teardown', async () => {
    const create = spyOn(URL, 'createObjectURL').mockReturnValue('blob:synced-preview')
    const revoke = spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    try {
      mount(
        fakeLibrary(async () => snapshot(), {
          kind: 'image',
          bytes: new Uint8Array([1, 2, 3]),
          contentType: 'image/png',
        }).library
      )
      await waitFor(() => button('plan.md') !== undefined, 'the rows')
      button('plan.md')!.click()
      await waitFor(
        () => document.querySelector('img[src="blob:synced-preview"]') !== null,
        'the image preview'
      )
      disposers.pop()?.()
      expect(create).toHaveBeenCalledTimes(1)
      expect(revoke.mock.calls.filter(([url]) => url === 'blob:synced-preview')).toEqual([
        ['blob:synced-preview'],
      ])
    } finally {
      create.mockRestore()
      revoke.mockRestore()
    }
  })

  test('a file that cannot be previewed says so and still downloads', async () => {
    mount(
      fakeLibrary(async () => snapshot(), {
        kind: 'download',
        bytes: new Uint8Array([1]),
        contentType: 'application/zip',
      }).library
    )
    await waitFor(() => button('plan.md') !== undefined, 'the rows')
    button('plan.md')!.click()
    await waitFor(() => text().includes('No preview. Download to open.'), 'the note')
    expect(button('Download')).toBeDefined()
  })

  test('an item that cannot be opened offers Try again', async () => {
    const fake = fakeLibrary(async () => snapshot())
    let failing = true
    ;(fake.library as unknown as { open: (i: SyncedItem) => Promise<SyncedContent> }).open =
      async () => {
        if (failing) throw new Error('offline')
        return { kind: 'text', text: 'back', truncated: false }
      }
    mount(fake.library)
    await waitFor(() => button('plan.md') !== undefined, 'the rows')
    button('plan.md')!.click()
    await waitFor(() => text().includes('Couldn’t open this item.'), 'the failure')
    failing = false
    button('Try again')!.click()
    await waitFor(() => text().includes('back'), 'the retried preview')
  })

  test('waiting for a key pauses newer items and keeps the older ones', async () => {
    mount(fakeLibrary(async () => snapshot({ waitingForKey: true })).library, [])
    await waitFor(() => toasted('Waiting for the newest key', 'warning') !== undefined, 'the note')
    expect(toasted('Waiting for the newest key')?.description).toBe(
      'Paused until a machine that manages this workspace shares the newest key.'
    )
    expect(text()).toContain('plan.md')
  })

  test('a browser that is not approved has nothing to read and says how to get access', () => {
    mount(undefined)
    expect(text()).toContain('Browser not approved yet')
    expect(text()).toContain('Approve this browser on another of your machines')
    expect(button('Refresh')).toBeUndefined()
  })

  test('a failed read says so in a toast, keeps what the last read showed, and Refresh reads again', async () => {
    let fail = false
    const fake = fakeLibrary(async () => {
      if (fail) throw new Error('network')
      return snapshot()
    })
    mount(fake.library)
    await waitFor(() => text().includes('plan.md'), 'the first read')
    fail = true
    recordedToasts.length = 0
    button('Refresh')!.click()
    await waitFor(() => recordedToasts.some((entry) => entry.tone === 'error'), 'the failure')
    expect(text()).not.toContain('Could not read the log')
    // The items from the last good read are still there to open.
    expect(text()).toContain('plan.md')
    fail = false
    await waitFor(() => button('Refresh')?.disabled === false, 'Refresh ready')
    button('Refresh')!.click()
    await waitFor(() => text().includes('Up to date'), 'the recovery')
  })

  test('signed out, it offers the sign-in sync needs instead of a retry that cannot help', async () => {
    let signIns = 0
    for (const reason of ['off', 'starting'] as const) {
      const root = document.createElement('div')
      document.body.append(root)
      const library = {
        refresh: async () => {
          throw new SyncedUnavailableError(reason)
        },
      } as unknown as SyncedLibrary
      const dispose = render(
        () => <SyncedSurface library={library} machines={[]} onSignIn={() => (signIns += 1)} />,
        root
      )
      await waitFor(() => root.textContent!.includes('Sign in to sync'), 'the sign-in offer')
      expect(button('Try again')).toBeUndefined()
      button('Sign in')!.click()
      dispose()
      root.remove()
    }
    expect(signIns).toBe(2)
  })

  test('a machine with Sync off says how to turn it on, and starting says to try again', async () => {
    let reason: 'off' | 'signed_out' | 'starting' = 'off'
    mount(
      fakeLibrary(async () => {
        throw new SyncedUnavailableError(reason)
      }).library
    )
    await waitFor(() => text().includes('Sync is off'), 'the off note')
    expect(text()).toContain('Turn on Cloud sync in Settings')
    expect(text()).not.toContain('Could not read the log')
    // Nothing to list, so the section's own empty state says why and opens the Sync settings.
    const note = document.querySelector<HTMLElement>('[data-synced-unavailable]')!
    expect(note.getAttribute('data-slot')).toBe('empty')
    expect(note.querySelector('button')?.textContent).toBe('Open settings')
    button('Open settings')!.click()
    expect(window.location.hash).toBe('#settings/device-sync')
    window.location.hash = ''
    reason = 'starting'
    button('Refresh')!.click()
    await waitFor(() => text().includes('Sync is starting'), 'the starting note')
    expect(document.querySelector('[data-synced-unavailable] button')?.textContent).toBe(
      'Try again'
    )
    // Signed out, sync never starts by itself, so waiting is not the advice.
    reason = 'signed_out'
    button('Try again')!.click()
    await waitFor(() => text().includes('Sign in to sync'), 'the signed-out note')
    expect(text()).not.toContain('Sync is starting')
  })

  test('an empty tab says what will appear there', async () => {
    mount(fakeLibrary(async () => snapshot({ items: [] })).library)
    await waitFor(() => text().includes('No artifacts yet'), 'the empty state')
    expect(text()).toContain('Saved artifacts show up here.')
  })

  test('the first read shows a loading state and no stale items', async () => {
    const gate = deferred<SyncedSnapshot>()
    mount(fakeLibrary(() => gate.promise).library)
    expect(openingItems()).not.toBeNull()
    expect(text()).not.toContain('plan.md')
    gate.resolve(snapshot())
    await waitFor(() => text().includes('plan.md'), 'the items')
  })

  test('going offline says so at once, keeps the list, and reads again when back online', async () => {
    const fake = fakeLibrary(async () => snapshot())
    mount(fake.library)
    await waitFor(() => text().includes('Up to date'), 'the first read')
    try {
      setOnline(false)
      await waitFor(() => toasted('You’re offline', 'warning') !== undefined, 'the offline note')
      expect(text()).toContain('plan.md')
      expect(text()).not.toContain('Up to date')
      expect(button('Refresh')?.disabled).toBe(true)
      const before = fake.calls.filter((call) => call === 'refresh').length
      setOnline(true)
      await waitFor(
        () => fake.calls.filter((call) => call === 'refresh').length > before,
        'a read on reconnect'
      )
      await waitFor(() => text().includes('Up to date'), 'the fresh list')
      expect(text()).not.toContain('You’re offline')
    } finally {
      setOnline(true)
    }
  })

  test('a revoked key drops the list and the preview, and says access was removed', async () => {
    let refuse = false
    const fake = fakeLibrary(async () => {
      if (refuse) throw new RequestError('SYNC_AUTHOR_REVOKED', 403)
      return snapshot()
    })
    mount(fake.library)
    await waitFor(() => button('plan.md') !== undefined, 'the rows')
    button('plan.md')!.click()
    await waitFor(() => text().includes('## Q3 plan'), 'the preview')
    refuse = true
    button('Refresh')!.click()
    await waitFor(() => text().includes('Access removed'), 'the refusal')
    expect(text()).not.toContain('plan.md')
    expect(text()).not.toContain('## Q3 plan')
    expect(text()).not.toContain('Could not read the log')
    expect(text()).not.toContain('Up to date')
  })

  test('a session that must sign in again is told so, not that the log failed', async () => {
    mount(
      fakeLibrary(async () => {
        throw new RequestError('SYNC_SIGNATURE_INVALID', 401)
      }).library
    )
    await waitFor(() => text().includes('Sign in again'), 'the sign-in note')
    expect(openingItems()).toBeNull()
  })

  test('an old list says it is out of date instead of up to date, and its items still open', async () => {
    mount(fakeLibrary(async () => snapshot()).library, machines, -1)
    await waitFor(() => text().includes('Out of date'), 'the stale chip')
    expect(text()).not.toContain('Up to date')
    button('plan.md')!.click()
    await waitFor(() => text().includes('## Q3 plan'), 'the preview')
  })

  test('session history labels Octy and harness sessions and the machine each came from', async () => {
    mount(
      fakeLibrary(async () =>
        snapshot({
          items: [
            item('lead', {
              kind: 'sessions',
              name: 'part 001.json',
              folder: 'Octy lead 2026-11-07 1403Z a1a1a1',
            }),
            item('cc', {
              kind: 'sessions',
              name: 'part 001.json',
              folder: 'Claude Code 2026-11-07 0930Z c3c3c3',
            }),
          ],
        })
      ).library
    )
    await waitFor(() => text().includes('Session history2'), 'the sessions')
    const sessions = [...document.querySelectorAll('[role="tab"]')].find((tab) =>
      tab.textContent?.startsWith('Session history')
    ) as HTMLElement
    sessions.click()
    await waitFor(() => text().includes('Claude Code · harness session'), 'the harness label')
    expect(text()).toContain('Octy lead')
    expect(text()).not.toContain('Octy lead · harness session')
    const rows = [...document.querySelectorAll('tbody tr')].map((row) => row.textContent ?? '')
    expect(rows.find((row) => row.includes('Claude Code'))).toContain('MacBook Pro')
  })
})
