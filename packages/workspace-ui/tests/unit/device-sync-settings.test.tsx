// Settings › Device sync, driven through a fake shell service the way a person uses it: each
// state the sync engine reports reads as its badge and note, the switch asks the shell to turn
// sync on or off, the folder buttons reach the shell, and the web app (no service) shows only a
// read-only note. The DOM is registered before the components load because Solid's browser build
// decides what it is when it is imported.
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import { createBrowserSettingsProvider, PreferenceSaveOutcomeUnknown } from '../../src/preferences'
import {
  defaultWorkspacePreferences,
  type DeviceSyncService,
  type DeviceSyncStatus,
  type WorkspacePlatformServices,
  type WorkspacePreferences,
  type WorkspaceSettingsProvider,
} from '../../src/platform'

GlobalRegistrator.register()

const { recordedToasts, recordedTitles, clearRecordedToasts } = await import('./toast-recorder')
const { promisesSettled } = await import('./until')

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { DeviceSyncSettings, formatSyncBytes, lastSyncedPhrase } =
  await import('../../src/device-sync-settings')
const { WorkspaceSettingsPanel } = await import('../../src/workspace-settings')

const { setShortcutPlatform } = await import('@adea-ai/dev-view/shortcuts')

const disposers: Array<() => void> = []

beforeEach(() => setShortcutPlatform('mac'))

afterEach(() => {
  setShortcutPlatform(undefined)
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  clearRecordedToasts()
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const { until } = await import('./until')
/** Waits for what the panel shows after its async read. */
const waitFor = (check: () => boolean, what: string) => until(check, what, 5_000)

const GB = 1_000_000_000

const base: DeviceSyncStatus = {
  enabled: true,
  folder: '~/Adea/Synced',
  state: 'synced',
  lastSyncedAt: new Date(Date.now() - 2 * 60_000).toISOString(),
  conflicts: 0,
  usage: { usedBytes: 2.4 * GB, quotaBytes: 10 * GB },
}

function fakeService(initial: Partial<DeviceSyncStatus> = {}) {
  let current: DeviceSyncStatus = { ...base, ...initial }
  const calls: string[] = []
  const service: DeviceSyncService = {
    async status() {
      calls.push('status')
      return current
    },
    async setEnabled(enabled) {
      calls.push(`setEnabled:${enabled}`)
      current = { ...current, enabled, state: enabled ? 'starting' : 'off' }
      return current
    },
    async chooseFolder() {
      calls.push('chooseFolder')
      current = { ...current, folder: '~/Documents/Shared' }
      return current
    },
    async revealFolder() {
      calls.push('revealFolder')
    },
    async syncNow() {
      calls.push('syncNow')
      current = { ...current, state: 'synced' }
      return current
    },
  }
  return { service, calls }
}

function mount(element: () => ReturnType<typeof DeviceSyncSettings>) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(element, container))
  return container
}

const text = (container: HTMLElement) => container.textContent ?? ''
const badge = (container: HTMLElement) =>
  container.querySelector('[data-slot="device-sync-badge"]')?.textContent
const syncSwitch = (container: HTMLElement) =>
  container.querySelector<HTMLInputElement>('input[aria-label="Sync this computer"]')
const soundSwitch = (container: HTMLElement) =>
  container.querySelector<HTMLInputElement>('input[aria-label="Play a sound"]')
const approvalSwitch = (container: HTMLElement) =>
  container.querySelector<HTMLInputElement>('input[aria-label="Approval needed"]')
const button = (container: HTMLElement, name: string) =>
  [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === name)

/** The Settings panel on its Device sync section, with or without the desktop service. */
const panel =
  (
    services?: WorkspacePlatformServices,
    section: 'account' | 'agents' | 'device-sync' | 'input-notifications' = 'device-sync',
    onSelectSection: (section: string) => void = () => undefined
  ) =>
  () => (
    <WorkspaceSettingsPanel
      section={section}
      accountAuthenticated
      accountLabel="Me"
      agents={[]}
      busy={false}
      onClose={() => undefined}
      onSelectSection={onSelectSection}
      onOpenAgents={() => undefined}
      onSignIn={() => undefined}
      onSignOut={() => undefined}
      services={services}
      workspace={{ id: 'ws-1', name: 'Studio' } as never}
    />
  )

describe('device sync settings', () => {
  test('an up-to-date device shows its folder, last sync, storage and the privacy note', async () => {
    const { service } = fakeService()
    const container = mount(() => <DeviceSyncSettings service={service} />)
    await waitFor(() => badge(container) === 'Up to date', 'the up-to-date badge')
    expect(syncSwitch(container)?.checked).toBe(true)
    expect(text(container)).toContain('~/Adea/Synced')
    expect(text(container)).toContain('Last synced 2 minutes ago.')
    expect(text(container)).toContain('2.4 GB of 10 GB used')
    // The retention note sits behind a help icon rather than in the page text.
    expect(container.querySelector('[aria-label="About Storage"]')).not.toBeNull()
    expect(text(container)).toContain("End-to-end encrypted. ADEA can't read it.")
    expect(button(container, 'Change…')).toBeDefined()
    expect(button(container, 'Show in Finder')).toBeDefined()
    // One switch turns on all three kinds (pi-device/sync/index.ts), so each reads as on.
    for (const kind of ['Files in the synced folder', 'Session history', 'Artifacts']) {
      const toggle = container.querySelector<HTMLInputElement>(`input[aria-label="${kind}"]`)
      expect(toggle?.checked).toBe(true)
      expect(toggle?.disabled).toBe(true)
    }
    expect(text(container)).not.toContain('Coming soon')
    // The artifacts folder is not the synced folder, so the row names it.
    expect(text(container)).toContain('~/Adea/Artifacts')
    // Plain copy only.
    expect(text(container)).not.toMatch(/\bCK\b|DEK|ciphertext|keyring/i)
  })

  test.each([
    ['waiting_for_key', {}, 'Paused', 'Waiting for the newest key.'],
    [
      'waiting_for_approval',
      { approval: { fingerprint: 'ab12-cd34', expiresAt: '2026-10-31T00:10:00.000Z' } },
      'Needs approval',
      'Approve this computer on another of your machines to start syncing. Open ADEA there and check that the request shows ab12-cd34.',
    ],
    [
      'synced',
      { refused: 1, conflicts: 2 },
      'Not all synced',
      'Some changes could not sync to your other machines.',
    ],
    ['synced', { conflicts: 2 }, '2 conflicts', 'Both copies kept (“conflict”)'],
    [
      'storage_full',
      { usage: { usedBytes: 10 * GB, quotaBytes: 10 * GB } },
      '10 GB of 10 GB',
      'Storage full. Changes stay local until space frees up.',
    ],
    ['folder_missing', {}, 'Paused', "The synced folder isn't there. Connect its drive"],
    ['offline', {}, 'Offline', "Offline. Changes sync when you're back."],
    ['unavailable', {}, 'Not running', 'Sign in to start syncing.'],
    ['failed', {}, 'Not synced', 'Sync hit a problem. It retries on its own.'],
  ] as const)('the %s state shows its badge and a toast', async (state, extra, label, note) => {
    const { service } = fakeService({ state, ...extra })
    const container = mount(() => <DeviceSyncSettings service={service} />)
    await waitFor(() => badge(container) === label, `the ${label} badge`)
    await waitFor(() => recordedTitles().some((title) => title.includes(note)), 'the toast')
    // A toast, so the sections keep their place.
    expect(text(container)).not.toContain(note)
  })

  test('signed out with sync on, the row offers the sign-in it waits for', async () => {
    const { service } = fakeService({ state: 'unavailable' })
    let signIns = 0
    const account = {
      authenticated: false,
      onSignIn: () => void (signIns += 1),
      onSignOut: () => undefined,
    }
    const container = mount(panel({ deviceSync: service, account }))
    await waitFor(() => button(container, 'Sign in') !== undefined, 'the sign-in button')
    button(container, 'Sign in')!.click()
    expect(signIns).toBe(1)
  })

  test('signed in, sync that is not running yet never asks for a sign-in', async () => {
    const { service } = fakeService({ state: 'unavailable' })
    const account = {
      authenticated: true,
      onSignIn: () => undefined,
      onSignOut: () => undefined,
    }
    const container = mount(panel({ deviceSync: service, account }))
    await waitFor(() => recordedTitles().length > 0, 'the toast')
    expect(recordedTitles()).toEqual(['Sync starts when Octy runs on this computer.'])
    expect(button(container, 'Sign in')).toBeUndefined()
  })

  test('Storage shows no empty section while there is no usage to show', async () => {
    const { service } = fakeService({ enabled: false, state: 'off', usage: undefined })
    const container = mount(() => <DeviceSyncSettings service={service} />)
    await waitFor(() => badge(container) === 'Off', 'the off badge')
    expect(text(container)).not.toContain('Storage')
  })

  test('the switch asks the shell to turn sync off and on', async () => {
    const { service, calls } = fakeService()
    const container = mount(() => <DeviceSyncSettings service={service} />)
    await waitFor(() => syncSwitch(container)?.checked === true, 'sync on')
    syncSwitch(container)!.click()
    await waitFor(() => badge(container) === 'Off', 'the off badge')
    expect(calls).toContain('setEnabled:false')
    expect(syncSwitch(container)?.checked).toBe(false)
    syncSwitch(container)!.click()
    await waitFor(() => badge(container) === 'Syncing', 'the syncing badge')
    expect(calls).toContain('setEnabled:true')
  })

  test('the folder buttons and Try again reach the shell', async () => {
    const { service, calls } = fakeService({ state: 'offline' })
    const container = mount(() => <DeviceSyncSettings service={service} />)
    await waitFor(() => badge(container) === 'Offline', 'the offline badge')
    button(container, 'Try again')!.click()
    await waitFor(() => badge(container) === 'Up to date', 'the synced badge')
    button(container, 'Change…')!.click()
    await waitFor(() => text(container).includes('~/Documents/Shared'), 'the new folder')
    button(container, 'Show in Finder')!.click()
    await waitFor(() => calls.includes('revealFolder'), 'the reveal')
    expect(calls).toContain('syncNow')
    expect(calls).toContain('chooseFolder')
  })

  test('a failed toggle says so and keeps the shown state', async () => {
    const { service } = fakeService()
    const failing: DeviceSyncService = {
      ...service,
      setEnabled: () => Promise.reject(new Error('device_sync_unavailable')),
    }
    const container = mount(() => <DeviceSyncSettings service={failing} />)
    await waitFor(() => badge(container) === 'Up to date', 'the up-to-date badge')
    syncSwitch(container)!.click()
    await waitFor(
      () =>
        recordedToasts.some(
          (entry) => entry.tone === 'error' && entry.title.includes("Couldn't turn off sync.")
        ),
      'the error toast'
    )
    expect(badge(container)).toBe('Up to date')
  })

  test('a failed toggle leaves the switch where sync still is', async () => {
    const { service } = fakeService()
    const container = mount(() => (
      <DeviceSyncSettings
        service={{ ...service, setEnabled: () => Promise.reject(new Error('disk full')) }}
      />
    ))
    await waitFor(() => syncSwitch(container)?.checked === true, 'sync on')
    syncSwitch(container)!.click()
    await waitFor(() => recordedToasts.length > 0, 'the error toast')
    expect(syncSwitch(container)?.checked).toBe(true)
  })

  test('a status read that started before a change never puts the old state back', async () => {
    const { service } = fakeService()
    const reads: Array<(status: DeviceSyncStatus) => void> = []
    const polls: Array<() => void> = []
    const realSetInterval = globalThis.setInterval
    globalThis.setInterval = ((callback: () => void) => {
      polls.push(callback)
      return 0
    }) as unknown as typeof setInterval
    let container: HTMLElement
    try {
      container = mount(() => (
        <DeviceSyncSettings
          service={{ ...service, status: () => new Promise((resolve) => reads.push(resolve)) }}
        />
      ))
    } finally {
      globalThis.setInterval = realSetInterval
    }
    await waitFor(() => reads.length === 1, 'the first read')
    reads[0]!(base)
    await waitFor(() => syncSwitch(container)?.checked === true, 'sync on')
    await promisesSettled()
    for (const poll of polls) poll()
    expect(reads).toHaveLength(2)
    // The storage reading makes this one slow; the person turns sync off meanwhile.
    syncSwitch(container)!.click()
    await waitFor(() => badge(container) === 'Off', 'the off badge')
    reads[1]!(base)
    await promisesSettled()
    expect(badge(container)).toBe('Off')
    expect(syncSwitch(container)?.checked).toBe(false)
  })

  test('a change that failed after it was saved shows what is true now', async () => {
    const { service } = fakeService({ enabled: false, state: 'off' })
    const container = mount(() => (
      <DeviceSyncSettings
        service={{
          ...service,
          setEnabled: async (enabled) => {
            await service.setEnabled(enabled)
            throw new Error('reconcile failed')
          },
        }}
      />
    ))
    await waitFor(() => badge(container) === 'Off', 'the off badge')
    syncSwitch(container)!.click()
    await waitFor(() => recordedToasts.length > 0, 'the error toast')
    await waitFor(() => badge(container) === 'Syncing', 'the saved state')
    expect(syncSwitch(container)?.checked).toBe(true)
  })

  test.each([
    ['mac', 'Show in Finder'],
    ['windows', 'Show in Explorer'],
    ['linux', 'Open in file manager'],
  ] as const)('on %s the folder button reads %s', async (platform, label) => {
    setShortcutPlatform(platform)
    const { service } = fakeService()
    const container = mount(() => <DeviceSyncSettings service={service} />)
    await waitFor(() => badge(container) === 'Up to date', 'the panel')
    expect(button(container, label)).toBeDefined()
  })

  test('on the web it shows a read-only note and no controls', () => {
    const container = mount(() => <DeviceSyncSettings />)
    expect(text(container)).toContain('Runs in ADEA Desktop')
    expect(text(container)).toContain('Encrypted on your machines')
    expect(container.querySelector('input')).toBeNull()
    // The only buttons are the help icons, which read the note aloud.
    const names = [...container.querySelectorAll('button')].map((b) => b.getAttribute('aria-label'))
    expect(names.every((name) => name?.startsWith('About '))).toBe(true)
  })

  test('the Settings panel renders the section from the injected service, or the web note', async () => {
    const { service } = fakeService()
    const desktop = mount(panel({ deviceSync: service }))
    await waitFor(() => badge(desktop) === 'Up to date', 'the desktop panel')
    const web = mount(panel())
    expect(text(web)).toContain('Runs in ADEA Desktop')
    expect(web.querySelector('input')).toBeNull()
  })

  test('an unknown settings save can be checked and restored from authoritative settings', async () => {
    let loads = 0
    const updates: Partial<WorkspacePreferences>[] = []
    const settings: WorkspaceSettingsProvider = {
      async load() {
        loads++
        return defaultWorkspacePreferences
      },
      async save() {
        throw new Error('full-snapshot save should not be used')
      },
      async update(patch) {
        updates.push(patch)
        if (updates.length === 1) {
          throw new PreferenceSaveOutcomeUnknown('desktop save timed out')
        }
        return { ...defaultWorkspacePreferences, ...patch }
      },
    }
    const container = mount(panel({ settings }, 'input-notifications'))
    await waitFor(() => loads === 1 && soundSwitch(container)?.checked === true, 'loaded settings')

    soundSwitch(container)!.click()
    await waitFor(
      () => button(container, 'Check saved settings') !== undefined,
      'the saved-settings check action'
    )
    expect(soundSwitch(container)?.checked).toBe(false)
    expect(text(container)).toContain('The settings save outcome is unknown.')
    expect(updates).toEqual([{ notificationSound: false }])

    button(container, 'Check saved settings')!.click()
    await waitFor(
      () =>
        loads === 2 &&
        soundSwitch(container)?.checked === true &&
        text(container).includes('Settings saved'),
      'the authoritative saved setting'
    )
    expect(button(container, 'Check saved settings')).toBeUndefined()
    approvalSwitch(container)!.click()
    await waitFor(
      () => updates.length === 2 && approvalSwitch(container)?.checked === false,
      'a setting saved after reconciliation'
    )
    expect(updates).toEqual([{ notificationSound: false }, { notifyApprovals: false }])
  })

  test('a saved choice shows only once it is read, never the default in its place', async () => {
    let answer!: (saved: WorkspacePreferences) => void
    const settings: WorkspaceSettingsProvider = {
      load: () => new Promise((resolve) => (answer = resolve)),
      save: async (next) => next,
      update: async (patch) => ({ ...defaultWorkspacePreferences, ...patch }),
    }
    const container = mount(panel({ settings }, 'input-notifications'))
    await promisesSettled()
    expect(text(container)).toContain('Play a sound')
    expect(soundSwitch(container)).toBeNull()

    answer({ ...defaultWorkspacePreferences, notificationSound: false })
    await waitFor(() => soundSwitch(container) !== null, 'the saved choice')
    expect(soundSwitch(container)?.checked).toBe(false)
    expect(approvalSwitch(container)?.checked).toBe(true)
  })

  test('a newer update retries an earlier unknown patch together with its own fields', async () => {
    const updates: Partial<WorkspacePreferences>[] = []
    const settings: WorkspaceSettingsProvider = {
      async load() {
        return defaultWorkspacePreferences
      },
      async save() {
        throw new Error('full-snapshot save should not be used')
      },
      async update(patch) {
        updates.push(patch)
        if (updates.length === 1) {
          throw new PreferenceSaveOutcomeUnknown('desktop save timed out')
        }
        return { ...defaultWorkspacePreferences, ...patch }
      },
    }
    const container = mount(panel({ settings }, 'input-notifications'))
    await waitFor(() => soundSwitch(container)?.checked === true, 'loaded settings')
    soundSwitch(container)!.click()
    await waitFor(
      () => button(container, 'Check saved settings') !== undefined,
      'the unknown first save'
    )

    approvalSwitch(container)!.click()
    await waitFor(
      () => updates.length === 2 && approvalSwitch(container)?.checked === false,
      'the newer save'
    )
    expect(updates).toEqual([
      { notificationSound: false },
      { notificationSound: false, notifyApprovals: false },
    ])
  })

  test('settings that cannot be loaded or saved say so', async () => {
    let offline = true
    const settings: WorkspaceSettingsProvider = {
      async load() {
        if (offline) throw new Error('offline')
        return defaultWorkspacePreferences
      },
      async save(next) {
        return next
      },
      async update() {
        throw new Error('disk full')
      },
    }
    const unread = mount(panel({ settings }, 'input-notifications'))
    await waitFor(() => recordedTitles().length > 0, 'the load failure')
    // Nothing was saved, so nothing is announced as a failed save.
    expect(text(unread)).not.toContain('could not be saved')
    expect(recordedTitles()).toEqual(['Couldn’t load settings. Try again.'])
    clearRecordedToasts()

    offline = false
    const container = mount(panel({ settings }, 'input-notifications'))
    await waitFor(() => soundSwitch(container)?.checked === true, 'loaded settings')
    soundSwitch(container)!.click()
    await waitFor(() => recordedTitles().length > 0, 'the save failure')
    expect(recordedTitles()).toEqual(['Couldn’t save settings. Try again.'])
  })

  test('two browser tabs with Settings open keep each other’s changes', async () => {
    const values = new Map<string, string>()
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
    }
    const tab = () => {
      const settings = createBrowserSettingsProvider(storage)
      return { settings, view: mount(panel({ settings }, 'input-notifications')) }
    }
    const [first, second] = [tab(), tab()]
    await waitFor(
      () =>
        soundSwitch(first.view)?.checked === true && approvalSwitch(second.view)?.checked === true,
      'both tabs'
    )
    soundSwitch(first.view)!.click()
    await waitFor(() => values.size === 1, 'the first save')
    approvalSwitch(second.view)!.click()
    await waitFor(
      () => [...values.values()].join().includes('"notifyApprovals":false'),
      'the second'
    )
    expect(await first.settings.load()).toMatchObject({
      notificationSound: false,
      notifyApprovals: false,
    })
  })

  test('a failed non-revertable setting remains in the next update while still displayed', async () => {
    const updates: Partial<WorkspacePreferences>[] = []
    const settings: WorkspaceSettingsProvider = {
      async load() {
        return defaultWorkspacePreferences
      },
      async save() {
        throw new Error('full-snapshot save should not be used')
      },
      async update(patch) {
        updates.push(patch)
        if (updates.length === 1) throw new Error('offline')
        return { ...defaultWorkspacePreferences, ...patch }
      },
    }
    const container = mount(panel({ settings }, 'input-notifications'))
    await waitFor(() => soundSwitch(container)?.checked === true, 'loaded settings')

    soundSwitch(container)!.click()
    await waitFor(
      () =>
        container.querySelector('[aria-live="polite"]')?.textContent ===
        'Settings could not be saved',
      'the definite save failure'
    )
    expect(soundSwitch(container)?.checked).toBe(false)
    approvalSwitch(container)!.click()
    await waitFor(
      () => updates.length === 2 && approvalSwitch(container)?.checked === false,
      'the later successful update'
    )
    expect(updates).toEqual([
      { notificationSound: false },
      { notificationSound: false, notifyApprovals: false },
    ])
  })

  test('an older failed revertable choice remains in a later retry when still displayed', async () => {
    const updates: Partial<WorkspacePreferences>[] = []
    const pending: Array<{
      reject(error: Error): void
      resolve(value: WorkspacePreferences): void
    }> = []
    const settings: WorkspaceSettingsProvider = {
      async load() {
        return defaultWorkspacePreferences
      },
      async save() {
        throw new Error('full-snapshot save should not be used')
      },
      update(patch) {
        updates.push(patch)
        return new Promise<WorkspacePreferences>((resolve, reject) => {
          pending.push({ resolve, reject })
        })
      },
    }
    const [section, setSection] = createSignal<'account' | 'input-notifications'>('account')
    const container = mount(() => (
      <WorkspaceSettingsPanel
        section={section()}
        accountAuthenticated
        accountLabel="Me"
        agents={[]}
        busy={false}
        onClose={() => undefined}
        onSelectSection={() => undefined}
        onOpenAgents={() => undefined}
        onSignIn={() => undefined}
        onSignOut={() => undefined}
        services={{ settings, appIcon: { apply: async () => true } }}
        workspace={{ id: 'ws-1', name: 'Studio' } as never}
      />
    ))
    await waitFor(
      () => container.querySelector('button[aria-label="Violet"]') !== null,
      'app icons'
    )

    container.querySelector<HTMLButtonElement>('button[aria-label="Violet"]')!.click()
    await waitFor(() => updates.length === 1, 'the revertable app icon update')
    setSection('input-notifications')
    await waitFor(() => soundSwitch(container) !== null, 'notification settings')
    soundSwitch(container)!.click()
    await waitFor(() => updates.length === 2, 'the newer notification update')

    pending[0]!.reject(new Error('first request failed'))
    pending[1]!.reject(new Error('second request failed'))
    await waitFor(() => text(container).includes('Settings could not be saved'), 'both failures')
    approvalSwitch(container)!.click()
    await waitFor(() => updates.length === 3, 'the later unrelated update')
    expect(updates[2]).toEqual({
      appIcon: 'violet',
      notificationSound: false,
      notifyApprovals: false,
    })
    pending[2]!.resolve({
      ...defaultWorkspacePreferences,
      appIcon: 'violet',
      notifyApprovals: false,
    })
  })

  test('a reverted failed app icon choice is absent from the next update', async () => {
    const updates: Partial<WorkspacePreferences>[] = []
    const settings: WorkspaceSettingsProvider = {
      async load() {
        return defaultWorkspacePreferences
      },
      async save() {
        throw new Error('full-snapshot save should not be used')
      },
      async update(patch) {
        updates.push(patch)
        if (updates.length === 1) throw new Error('offline')
        return { ...defaultWorkspacePreferences, ...patch }
      },
    }
    const [section, setSection] = createSignal<'account' | 'input-notifications'>('account')
    const container = mount(() => (
      <WorkspaceSettingsPanel
        section={section()}
        accountAuthenticated
        accountLabel="Me"
        agents={[]}
        busy={false}
        onClose={() => undefined}
        onSelectSection={() => undefined}
        onOpenAgents={() => undefined}
        onSignIn={() => undefined}
        onSignOut={() => undefined}
        services={{ settings, appIcon: { apply: async () => true } }}
        workspace={{ id: 'ws-1', name: 'Studio' } as never}
      />
    ))
    await waitFor(
      () => container.querySelector('button[aria-label="Violet"]') !== null,
      'app icons'
    )

    container.querySelector<HTMLButtonElement>('button[aria-label="Violet"]')!.click()
    await waitFor(
      () => recordedTitles().includes('Could not save the app icon.'),
      'the icon save failure'
    )
    await waitFor(
      () =>
        container.querySelector('button[aria-label="Violet"]')?.getAttribute('aria-pressed') ===
        'false',
      'the saved icon back on screen'
    )
    setSection('input-notifications')
    await waitFor(() => approvalSwitch(container) !== null, 'notification settings')
    approvalSwitch(container)!.click()
    await waitFor(() => updates.length === 2, 'the later successful update')
    expect(updates).toEqual([{ appIcon: 'violet' }, { notifyApprovals: false }])
  })

  test('a failed saved-settings check keeps the unknown message and action', async () => {
    let loads = 0
    const settings: WorkspaceSettingsProvider = {
      async load() {
        loads++
        if (loads > 1) throw new Error('offline')
        return defaultWorkspacePreferences
      },
      async save() {
        throw new Error('full-snapshot save should not be used')
      },
      async update() {
        throw new PreferenceSaveOutcomeUnknown('desktop save timed out')
      },
    }
    const container = mount(panel({ settings }, 'input-notifications'))
    await waitFor(() => loads === 1 && soundSwitch(container)?.checked === true, 'loaded settings')

    soundSwitch(container)!.click()
    await waitFor(
      () => button(container, 'Check saved settings') !== undefined,
      'the saved-settings check action'
    )
    button(container, 'Check saved settings')!.click()

    await waitFor(
      () => text(container).includes('Couldn’t check saved settings. Reload.'),
      'the failed check message'
    )
    expect(soundSwitch(container)?.checked).toBe(false)
    expect(button(container, 'Check saved settings')).toBeDefined()
    expect(container.querySelector('[aria-live="polite"]')?.textContent).toContain(
      'The settings save outcome is unknown.'
    )
  })
})

describe('device sync copy helpers', () => {
  test('formats sizes in decimal units', () => {
    expect(formatSyncBytes(2.4 * GB)).toBe('2.4 GB')
    expect(formatSyncBytes(10 * GB)).toBe('10 GB')
    expect(formatSyncBytes(512)).toBe('512 bytes')
    expect(formatSyncBytes(1_500_000)).toBe('1.5 MB')
    // Rounding up to a full unit reads as the next one.
    expect(formatSyncBytes(999_600)).toBe('1 MB')
    expect(formatSyncBytes(999_999_999)).toBe('1 GB')
  })

  test('says when the device last synced', () => {
    const now = Date.parse('2026-10-31T12:00:00Z')
    expect(lastSyncedPhrase(undefined, now)).toBe('')
    expect(lastSyncedPhrase('2026-10-31T11:59:30Z', now)).toBe('Last synced just now.')
    expect(lastSyncedPhrase('2026-10-31T11:58:00Z', now)).toBe('Last synced 2 minutes ago.')
    expect(lastSyncedPhrase('2026-10-31T09:00:00Z', now)).toBe('Last synced 3 hours ago.')
    expect(lastSyncedPhrase('2026-10-30T12:00:00Z', now)).toBe('Last synced yesterday.')
  })
})

test('the status poll waits while the window is hidden and reads again on return', async () => {
  const { service, calls } = fakeService()
  const intervals: Array<() => void> = []
  const realSetInterval = globalThis.setInterval
  globalThis.setInterval = ((callback: () => void) => {
    intervals.push(callback)
    return 0
  }) as unknown as typeof setInterval
  try {
    mount(() => <DeviceSyncSettings service={service} />)
  } finally {
    globalThis.setInterval = realSetInterval
  }
  await waitFor(() => calls.length === 1, 'the first status')
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
  try {
    for (const poll of intervals) poll()
    // The intervals are held here, so a read the polls started would be promise-only work.
    await promisesSettled()
    expect(calls).toEqual(['status'])
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    document.dispatchEvent(new Event('visibilitychange'))
    await waitFor(() => calls.length === 2, 'a status read on return')
  } finally {
    // The document's own getter answers again.
    delete (document as { visibilityState?: unknown }).visibilityState
  }
})

test('Harnesses and accounts opens the Harnesses page, which lists both', () => {
  const opened: string[] = []
  const container = mount(panel(undefined, 'agents', (section) => opened.push(section)))
  button(container, 'Open Harnesses')?.click()
  expect(opened).toEqual(['machine-agents'])
})
