// Settings › Device sync, driven through a fake shell service the way a person uses it: each
// state the sync engine reports reads as its badge and note, the switch asks the shell to turn
// sync on or off, the folder buttons reach the shell, and the web app (no service) shows only a
// read-only note. The DOM is registered before the components load because Solid's browser build
// decides what it is when it is imported.
import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import { PreferenceSaveOutcomeUnknown } from '../../src/preferences'
import {
  defaultWorkspacePreferences,
  type DeviceSyncService,
  type DeviceSyncStatus,
  type WorkspacePlatformServices,
  type WorkspacePreferences,
  type WorkspaceSettingsProvider,
} from '../../src/platform'

GlobalRegistrator.register()

// Outcomes such as a failed app icon save are toasts; record their titles.
const notices: string[] = []
const recordNotice = (title: string) => {
  notices.push(title)
}
mock.module('@adea-ai/app-ui/lib/notify', () => ({
  notifyError: recordNotice,
  notifyWarning: recordNotice,
  notifyInfo: recordNotice,
  notifySuccess: recordNotice,
  dismissNotice: () => undefined,
  createNoticeToast: () => undefined,
}))

const { render } = await import('solid-js/web')
const { createSignal } = await import('solid-js')
const { DeviceSyncSettings, formatSyncBytes, lastSyncedPhrase } =
  await import('../../src/device-sync-settings')
const { WorkspaceSettingsPanel } = await import('../../src/workspace-settings')

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`the panel never showed ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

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
  container.querySelector<HTMLInputElement>('input[aria-label="Sync this device"]')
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
    section: 'account' | 'device-sync' | 'input-notifications' = 'device-sync'
  ) =>
  () => (
    <WorkspaceSettingsPanel
      section={section}
      accountAuthenticated
      accountLabel="Me"
      agents={[]}
      busy={false}
      onClose={() => undefined}
      onSelectSection={() => undefined}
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
    // Only files sync today; the other kinds are shown off, disabled and labelled.
    for (const kind of ['Session history', 'Artifacts']) {
      const toggle = container.querySelector<HTMLInputElement>(
        `input[aria-label="${kind}, coming soon"]`
      )
      expect(toggle?.checked).toBe(false)
      expect(toggle?.disabled).toBe(true)
    }
    expect(text(container).match(/Coming soon/g)).toHaveLength(2)
    // Plain copy only.
    expect(text(container)).not.toMatch(/\bCK\b|DEK|ciphertext|keyring/i)
  })

  test.each([
    ['waiting_for_key', {}, 'Paused', 'Waiting for the newest key.'],
    [
      'waiting_for_approval',
      { approval: { fingerprint: 'ab12-cd34', expiresAt: '2026-10-31T00:10:00.000Z' } },
      'Needs approval',
      'Approve this device on your primary device to start syncing. Open ADEA there and check that the request shows ab12-cd34.',
    ],
    ['synced', { conflicts: 2 }, '2 conflicts', 'Both copies kept (“conflict”)'],
    [
      'storage_full',
      { usage: { usedBytes: 10 * GB, quotaBytes: 10 * GB } },
      '10 GB of 10 GB',
      'Storage full. Changes stay local until space frees up.',
    ],
    ['offline', {}, 'Offline', "Offline. Changes sync when you're back."],
    ['unavailable', {}, 'Not running', 'Sign in to start syncing.'],
    ['failed', {}, 'Not synced', 'Sync hit a problem. It retries on its own.'],
  ] as const)('the %s state shows its badge and note', async (state, extra, label, note) => {
    const { service } = fakeService({ state, ...extra })
    const container = mount(() => <DeviceSyncSettings service={service} />)
    await waitFor(() => badge(container) === label, `the ${label} badge`)
    expect(text(container)).toContain(note)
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
    await waitFor(() => badge(container) === 'Syncing…', 'the syncing badge')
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
    await waitFor(() => text(container).includes("Couldn't turn off sync."), 'the error')
    expect(badge(container)).toBe('Up to date')
  })

  test('on the web it shows a read-only note and no controls', () => {
    const container = mount(() => <DeviceSyncSettings />)
    expect(text(container)).toContain('Runs in the desktop app')
    expect(text(container)).toContain('Encrypted on your devices')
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
    expect(text(web)).toContain('Runs in the desktop app')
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
    await waitFor(() => notices.includes('Could not save the app icon.'), 'the icon save failure')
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

  test('an available update provider receives an empty patch for an unchanged preference', async () => {
    const patches: Partial<WorkspacePreferences>[] = []
    const settings: WorkspaceSettingsProvider = {
      async load() {
        return defaultWorkspacePreferences
      },
      async save() {
        throw new Error('full-snapshot save should not be used')
      },
      async update(patch) {
        patches.push(patch)
        return defaultWorkspacePreferences
      },
    }
    const container = mount(panel({ settings }, 'input-notifications'))
    await waitFor(
      () => container.querySelector('input[aria-label="Dictation language"]') !== null,
      'the dictation language setting'
    )

    container
      .querySelector<HTMLInputElement>('input[aria-label="Dictation language"]')!
      .dispatchEvent(new Event('blur'))
    await waitFor(() => patches.length === 1, 'the empty preference patch')
    expect(patches).toEqual([{}])
  })

  test('typing a dictation language persists it as a field-level update on blur', async () => {
    const patches: Partial<WorkspacePreferences>[] = []
    let current = { ...defaultWorkspacePreferences }
    const settings: WorkspaceSettingsProvider = {
      async load() {
        return current
      },
      async save(next) {
        current = next
        return current
      },
      async update(patch) {
        patches.push(patch)
        current = { ...current, ...patch }
        return current
      },
    }
    const container = mount(panel({ settings }, 'input-notifications'))
    await waitFor(
      () => container.querySelector('input[aria-label="Dictation language"]') !== null,
      'the dictation language setting'
    )
    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Dictation language"]'
    )!
    input.value = 'es-PR'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new Event('blur'))
    await waitFor(() => patches.length === 1, 'the saved language patch')
    expect(patches).toEqual([{ dictationLocale: 'es-PR' }])
    expect(current.dictationLocale).toBe('es-PR')
  })

  test('a concurrent save does not erase a language draft before blur', async () => {
    const patches: Partial<WorkspacePreferences>[] = []
    let current = { ...defaultWorkspacePreferences }
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const settings: WorkspaceSettingsProvider = {
      async load() {
        return current
      },
      async save(next) {
        current = next
        return current
      },
      async update(patch) {
        patches.push(patch)
        if (patches.length === 1) await gate
        current = { ...current, ...patch }
        return current
      },
    }
    const container = mount(panel({ settings }, 'input-notifications'))
    await waitFor(() => approvalSwitch(container)?.checked === true, 'loaded settings')
    approvalSwitch(container)!.click()
    await waitFor(() => patches.length === 1, 'the first save')
    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Dictation language"]'
    )!
    input.value = 'es-PR'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    release()
    await waitFor(() => text(container).includes('Settings saved'), 'the first save result')
    expect(input.value).toBe('es-PR')
    input.dispatchEvent(new Event('blur'))
    await waitFor(() => patches.length === 2, 'the language save')
    expect(patches).toEqual([{ notifyApprovals: false }, { dictationLocale: 'es-PR' }])
    expect(current.dictationLocale).toBe('es-PR')
  })
})

describe('device sync copy helpers', () => {
  test('formats sizes in decimal units', () => {
    expect(formatSyncBytes(2.4 * GB)).toBe('2.4 GB')
    expect(formatSyncBytes(10 * GB)).toBe('10 GB')
    expect(formatSyncBytes(512)).toBe('512 bytes')
    expect(formatSyncBytes(1_500_000)).toBe('1.5 MB')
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
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(calls).toEqual(['status'])
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    document.dispatchEvent(new Event('visibilitychange'))
    await waitFor(() => calls.length === 2, 'a status read on return')
  } finally {
    // The document's own getter answers again.
    delete (document as { visibilityState?: unknown }).visibilityState
  }
})
