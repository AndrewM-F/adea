// Settings › Device sync, driven through a fake shell service the way a person uses it: each
// state the sync engine reports reads as its badge and note, the switch asks the shell to turn
// sync on or off, the folder buttons reach the shell, and the web app (no service) shows only a
// read-only note. The DOM is registered before the components load because Solid's browser build
// decides what it is when it is imported.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DeviceSyncService, DeviceSyncStatus } from '../../src/platform'

GlobalRegistrator.register()

const { render } = await import('solid-js/web')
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
const button = (container: HTMLElement, name: string) =>
  [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === name)

/** The Settings panel on its Device sync section, with or without the desktop service. */
const panel = (services?: { deviceSync: DeviceSyncService }) => () => (
  <WorkspaceSettingsPanel
    section="device-sync"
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
    expect(text(container)).toContain(
      "Adea stores only encrypted copies. It never sees file names, contents or history, and can't open them."
    )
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
    [
      'waiting_for_key',
      {},
      'Paused',
      "Your primary device hasn't shared the newest key with this one yet.",
    ],
    [
      'waiting_for_approval',
      { approval: { fingerprint: 'ab12-cd34', expiresAt: '2026-10-31T00:10:00.000Z' } },
      'Needs approval',
      'Approve this device on your primary device to start syncing. Open Adea there and check that the request shows ab12-cd34.',
    ],
    ['synced', { conflicts: 2 }, '2 conflicts', 'has “conflict” in its name'],
    [
      'storage_full',
      { usage: { usedBytes: 10 * GB, quotaBytes: 10 * GB } },
      '10 GB of 10 GB',
      'Sync storage is full, so new changes stay on this device for now.',
    ],
    ['offline', {}, 'Offline', "Can't reach Adea. Changes are kept on this device"],
    ['unavailable', {}, 'Not running', "Sync starts once you're signed in"],
    ['failed', {}, 'Not synced', 'Sync stopped because of a problem on this device.'],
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
