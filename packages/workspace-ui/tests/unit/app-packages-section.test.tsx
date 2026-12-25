import { afterAll, afterEach, expect, test, spyOn } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

// An address of its own, or every icon path is an invalid URL and fails at once.
GlobalRegistrator.register({ url: 'http://127.0.0.1/' })

/** Images made off the page, for a test to fail. */
const images: HTMLImageElement[] = []
const NativeImage = globalThis.Image
globalThis.Image = function trackedImage() {
  const image = new NativeImage()
  images.push(image)
  return image
} as unknown as typeof Image

const { recordedTitles, recordedToasts, clearRecordedToasts } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { AppPackagesSection } = await import('../../src/app-packages-section')
const { appPackageFailureCopy, appPackageSandboxCopy, appPermissionCopy, formatAppSize } =
  await import('../../src/app-packages')
type Service = import('../../src/app-packages').AppPackagesLibraryService
type State = import('../../src/app-packages').AppPackagesState
type AppPackage = import('../../src/app-packages').AppPackage

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}
const until = async (met: () => boolean) => {
  while (!met()) await settle()
}
const button = (text: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (candidate) => candidate.textContent?.trim() === text
  )
const text = () => document.body.textContent ?? ''

const NOTES: AppPackage = {
  id: 'dev.example.notes',
  name: 'Notes',
  publisher: 'Example',
  description: 'Quick notes beside your sessions',
  kind: 'module',
  source: 'team',
  verified: true,
  permissions: ['project-files', 'network:api.example.dev'],
  available: { version: '1.0.0', bytes: 2_500_000, unpackedBytes: 6_000_000 },
  updateAvailable: false,
}

function fakeService(initial: State, overrides: Partial<Service> = {}) {
  let state = initial
  const calls: unknown[][] = []
  const service: Service = {
    state: async () => state,
    refresh: async () => (calls.push(['refresh']), state),
    install: async (source, id, grants) => {
      calls.push(['install', source, id, grants])
      state = {
        ...state,
        apps: state.apps.map((app) =>
          app.id === id ? { ...app, installed: { version: '1.0.0', grants } } : app
        ),
      }
      return state
    },
    update: async (id) => (calls.push(['update', id]), state),
    addLink: async (url) => {
      calls.push(['addLink', url])
      return { kind: 'package', preview: { token: 'tok-1', app: MINE } }
    },
    stageFolder: async () => (calls.push(['stageFolder']), { token: 'tok-2', app: MINE }),
    installStaged: async (token, grants) => {
      calls.push(['installStaged', token, grants])
      state = {
        ...state,
        apps: [...state.apps, { ...MINE, installed: { version: '0.1.0', grants } }],
      }
      return state
    },
    discardStaged: async (token) => (calls.push(['discardStaged', token]), state),
    uninstall: async (id, keepData) => {
      calls.push(['uninstall', id, keepData])
      state = {
        ...state,
        apps: state.apps.map((app) => (app.id === id ? { ...app, installed: undefined } : app)),
      }
      return state
    },
    load: async () => (calls.push(['load']), ['dev.example.notes']),
    unload: (id) => void calls.push(['unload', id]),
    grants: () => undefined,
    assetUrl: () => undefined,
    startSidecar: async () => ({ status: 'unavailable' }),
    restartSidecar: async () => ({ status: 'unavailable' }),
    setEnabled: async () => {},
    project: async () => undefined,
    secrets: () => ({ keys: async () => [], set: async () => {}, delete: async () => {} }),
    storage: () => ({ get: async () => undefined, set: async () => {}, delete: async () => {} }),
    settings: () => ({ read: async () => undefined, write: async () => {} }),
    ...overrides,
  }
  return { service, calls }
}

const MINE: AppPackage = {
  id: 'dev.me.scratch',
  name: 'Scratch',
  publisher: 'Me',
  description: 'My own app',
  kind: 'module',
  source: 'local',
  verified: false,
  origin: '/home/me/scratch',
  permissions: ['clipboard-write'],
  available: { version: '0.1.0', bytes: 4096, unpackedBytes: 4096 },
  updateAvailable: false,
}

const READY: State = {
  sources: [{ id: 'team', name: 'Team apps', kind: 'private', status: 'ready', needsToken: false }],
  apps: [NOTES],
  revoked: [],
}

test('reads the catalogs when it renders, lists apps with their size, and hides the From Adea section', async () => {
  const { service, calls } = fakeService({
    ...READY,
    sources: [
      { id: 'adea', name: 'Adea', kind: 'adea', status: 'ready', needsToken: false },
      ...READY.sources,
    ],
    apps: [
      {
        ...NOTES,
        id: 'adea.design',
        name: 'Design',
        source: 'adea',
      },
      NOTES,
    ],
  })
  dispose = render(() => <AppPackagesSection service={service} search="" />, document.body)
  await settle()
  expect(calls).toEqual([['refresh']])
  expect(text()).not.toContain('From Adea')
  expect(document.querySelector('[data-app-package="adea.design"]')).toBeNull()
  expect(text()).toContain('Added catalogs')
  expect(text()).toContain('Notes')
  expect(text()).toContain('2.4 MB')
})

test('Install shows what the app asks for, installs with those grants, then loads it', async () => {
  const installed: string[] = []
  const { service, calls } = fakeService(READY)
  dispose = render(
    () => (
      <AppPackagesSection service={service} search="" onInstalled={(id) => installed.push(id)} />
    ),
    document.body
  )
  await settle()
  document.querySelector<HTMLButtonElement>('button[aria-label="Install Notes"]')!.click()
  await settle()
  expect(text()).toContain('Read and change files in the open project')
  expect(text()).toContain('Connect to api.example.dev')
  button('Install')!.click()
  await settle()
  expect(calls).toContainEqual(['install', 'team', 'dev.example.notes', NOTES.permissions])
  expect(calls).toContainEqual(['load'])
  expect(installed).toEqual(['dev.example.notes'])
  expect(recordedTitles()).toContain('Notes was installed.')
  expect(text()).toContain('Installed 1.0.0')
})

test('install updates the chosen tile without remounting other catalog tiles', async () => {
  const { service } = fakeService({
    ...READY,
    apps: [NOTES, { ...NOTES, id: 'dev.example.calendar', name: 'Calendar' }],
  })
  dispose = render(() => <AppPackagesSection service={service} search="" />, document.body)
  await settle()
  const selected = document.querySelector('[data-app-package="dev.example.notes"]')!
  const untouched = document.querySelector('[data-app-package="dev.example.calendar"]')!
  expect(untouched).not.toBeNull()
  document.querySelector<HTMLButtonElement>('button[aria-label="Install Notes"]')!.click()
  await settle()
  button('Install')!.click()
  await settle()

  expect(document.querySelector('[data-app-package="dev.example.calendar"]')).toBe(untouched)
  expect(document.querySelector('[data-app-package="dev.example.notes"]')).toBe(selected)
  expect(selected.getAttribute('data-enabled')).toBe('true')
  expect(selected.textContent).toContain('Installed 1.0.0')
})

test('Uninstall keeps data unless the owner deletes it, and unloads the app', async () => {
  const removed: string[] = []
  const { service, calls } = fakeService({
    ...READY,
    apps: [{ ...NOTES, installed: { version: '1.0.0', grants: [] } }],
  })
  dispose = render(
    () => (
      <AppPackagesSection service={service} search="" onUninstalled={(id) => removed.push(id)} />
    ),
    document.body
  )
  await settle()
  button('Uninstall')!.click()
  await settle()
  // The dialog renders after the tile, so its Uninstall (keep data) is the last one.
  expect(
    document.querySelector('[data-step="uninstall"] [data-app-summary]')?.textContent
  ).toContain('Notes1.0.0')
  expect(document.querySelector('[data-step="uninstall"]')?.textContent).toContain(
    'keeps its data and the keys you saved for it'
  )
  ;[...document.querySelectorAll<HTMLButtonElement>('button')]
    .filter((candidate) => candidate.textContent?.trim() === 'Uninstall')
    .at(-1)!
    .click()
  await settle()
  expect(calls).toContainEqual(['uninstall', 'dev.example.notes', true])
  expect(calls).toContainEqual(['unload', 'dev.example.notes'])
  expect(removed).toEqual(['dev.example.notes'])
  expect(recordedTitles().join(' ')).toContain('Its data was kept.')
})

test('a refusal toasts plain copy and changes nothing', async () => {
  const { service } = fakeService(READY, {
    install: async () => {
      throw new Error('archive_mismatch')
    },
  })
  dispose = render(() => <AppPackagesSection service={service} search="" />, document.body)
  await settle()
  document.querySelector<HTMLButtonElement>('button[aria-label="Install Notes"]')!.click()
  await settle()
  button('Install')!.click()
  await settle()
  expect(recordedTitles().join(' ')).toContain("The download didn't match the app list.")
})

const recordedDetails = () => recordedToasts.map((entry) => entry.description).join(' ')

test('sources that are not ready, revocations and search are shown', async () => {
  const { service } = fakeService({
    sources: [
      { id: 'team', name: 'Team apps', kind: 'gitlab', status: 'needs_token', needsToken: true },
    ],
    apps: [NOTES],
    revoked: [
      { id: 'dev.example.old', reason: 'security issue' },
      { id: 'dev.example.keys', name: 'Keys', reason: 'It leaked keys.' },
    ],
  })
  dispose = render(() => <AppPackagesSection service={service} search="zzz" />, document.body)
  await settle()
  expect(recordedDetails()).toContain('Team apps needs a token.')
  expect(recordedDetails()).toContain(
    'dev.example.old was removed by its publisher: security issue.'
  )
  expect(recordedDetails()).toContain(
    'Keys was removed by its publisher: It leaked keys. Its data was kept.'
  )
  expect(text()).toContain('No apps to install match this search.')
})

test('a removal is said on one visit, not on every one', async () => {
  const revoked = [{ id: 'dev.example.keys', name: 'Keys', reason: 'It leaked keys.' }]
  let state: State = { ...READY, revoked }
  let marked = 0
  const { service } = fakeService(state, {
    state: async () => state,
    refresh: async () => state,
    removalsSeen: async () => {
      marked += 1
      return (state = { ...state, revoked: revoked.map((entry) => ({ ...entry, seen: true })) })
    },
  })
  dispose = render(() => <AppPackagesSection service={service} search="" />, document.body)
  await settle()
  expect([recordedDetails().includes('Keys was removed'), marked]).toEqual([true, 1])
  dispose()
  clearRecordedToasts()
  dispose = render(() => <AppPackagesSection service={service} search="" />, document.body)
  await settle()
  expect([recordedDetails().includes('Keys was removed'), marked]).toEqual([false, 1])
})

test('an added catalog can be removed, also one that does not answer', async () => {
  const removed: string[] = []
  const down: State = { ...READY, sources: [{ ...READY.sources[0]!, status: 'error' }], apps: [] }
  const { service } = fakeService(down, {
    removeSource: async (id) => {
      removed.push(id)
      return { ...down, sources: [] }
    },
  })
  dispose = render(() => <AppPackagesSection service={service} search="" />, document.body)
  await settle()
  document.querySelector<HTMLButtonElement>('[aria-label="Remove Team apps"]')!.click()
  await settle()
  expect(removed).toEqual(['team'])
  expect(document.querySelector('[data-app-packages-source]')).toBeNull()
})

test('copy helpers', () => {
  expect(appPermissionCopy('mcp-server')).toBe('Offer tools to your agents')
  expect(appPermissionCopy('network:x.dev')).toBe('Connect to x.dev')
  expect(appPackageFailureCopy('whatever')).toBe("That didn't work. Nothing changed. Try again.")
  expect(formatAppSize(512)).toBe('512 B')
  expect(formatAppSize(4096)).toBe('4 KB')
})

test('an unverified app is labelled, and its consent step warns before the permissions', async () => {
  const { service, calls } = fakeService({
    ...READY,
    apps: [{ ...NOTES, source: 'community', verified: false }],
  })
  dispose = render(() => <AppPackagesSection service={service} search="" />, document.body)
  await settle()
  expect(document.querySelector('[data-unverified]')?.textContent?.trim()).toBe('Unverified')
  document.querySelector<HTMLButtonElement>('button[aria-label="Install Notes"]')!.click()
  await settle()
  const consent = document.querySelector('[data-step="consent"]')!.textContent ?? ''
  expect(consent).toContain('Unverified app')
  expect(consent).toContain('It runs inside ADEA with your access')
  expect(consent.indexOf('your access')).toBeLessThan(consent.indexOf('It will be able to'))
  button('Install')!.click()
  await settle()
  expect(calls).toContainEqual(['install', 'community', 'dev.example.notes', NOTES.permissions])
})

const COMMUNITY_READY: State = {
  sources: [
    ...READY.sources,
    { id: 'community', name: 'Community', kind: 'community', status: 'ready', needsToken: false },
  ],
  apps: [
    NOTES,
    {
      ...NOTES,
      id: 'community.base64',
      name: 'Base64',
      publisher: 'DanielSinclair, ported by Adea community',
      description: 'Encode or decode Base64 text',
      source: 'community',
      verified: false,
      icon: '/__apps/_icons/community/community.base64/0.1.0',
      permissions: ['clipboard-write'],
    },
  ],
  revoked: [],
}

test('community apps get their own section, with catalog icons and one unreviewed note', async () => {
  const { service, calls } = fakeService(COMMUNITY_READY)
  dispose = render(() => <AppPackagesSection service={service} search="" />, document.body)
  await settle()
  const section = document.querySelector('[data-app-packages-community]')!
  expect(section.textContent).toContain('Community')
  // What Community means sits behind the heading's info button, with Install from link beside it.
  expect(section.querySelector('[data-app-packages-about="community"]')).not.toBeNull()
  expect(section.querySelector('h2')!.parentElement!.textContent).toContain('Install from link')
  expect(section.querySelector('[data-app-package="community.base64"]')).not.toBeNull()
  expect(section.querySelector('[data-app-package="dev.example.notes"]')).toBeNull()
  expect(section.querySelector('img')?.getAttribute('src')).toBe(
    '/__apps/_icons/community/community.base64/0.1.0'
  )
  // No per-tile Unverified caption inside Community; the consent step still warns.
  expect(document.querySelector('[data-unverified]')).toBeNull()
  section.querySelector<HTMLButtonElement>('button[aria-label="Install Base64"]')!.click()
  await settle()
  const consent = document.querySelector('[data-step="consent"]')!.textContent ?? ''
  expect(consent).toContain('Unverified app')
  button('Install')!.click()
  await settle()
  expect(calls).toContainEqual(['install', 'community', 'community.base64', ['clipboard-write']])
})

test('a glyph icon (SVG) is drawn in the text colour through a mask', async () => {
  const { service } = fakeService({
    ...COMMUNITY_READY,
    apps: COMMUNITY_READY.apps.map((app) =>
      app.icon ? { ...app, iconKind: 'glyph' as const } : app
    ),
  })
  dispose = render(() => <AppPackagesSection service={service} search="" />, document.body)
  await settle()
  const glyph = document.querySelector<HTMLElement>('[data-app-icon="glyph"]')!
  expect(glyph.querySelector('img')).toBeNull()
  expect(glyph.innerHTML).toContain('/__apps/_icons/community/community.base64/0.1.0')
})

test('an icon that cannot be read gives way to the package glyph', async () => {
  for (const iconKind of ['image', 'glyph'] as const) {
    const { service } = fakeService({
      ...COMMUNITY_READY,
      apps: COMMUNITY_READY.apps.map((app) => (app.icon ? { ...app, iconKind } : app)),
    })
    dispose = render(() => <AppPackagesSection service={service} search="" />, document.body)
    await settle()
    const tile = document.querySelector('[data-app-package="community.base64"]')!
    expect(tile.querySelector(`[data-app-icon="${iconKind}"]`)).not.toBeNull()
    if (iconKind === 'image') tile.querySelector('img')!.dispatchEvent(new Event('error'))
    else for (const image of images) image.dispatchEvent(new Event('error'))
    await settle()
    expect(tile.querySelector('[data-app-icon]')).toBeNull()
    expect(tile.querySelector('.workspace-app-library__tile-icon svg')).not.toBeNull()
    dispose()
    document.body.innerHTML = ''
  }
})

test('the Community section waits for its catalog, and search covers it', async () => {
  const notReady: State = {
    ...COMMUNITY_READY,
    sources: COMMUNITY_READY.sources.map((source) =>
      source.id === 'community' ? { ...source, status: 'unreachable' as const } : source
    ),
  }
  const first = fakeService(notReady)
  dispose = render(() => <AppPackagesSection service={first.service} search="" />, document.body)
  await settle()
  expect(document.querySelector('[data-app-packages-community]')).toBeNull()
  expect(recordedDetails()).toContain("Community couldn't be reached.")
  dispose()
  document.body.innerHTML = ''
  const second = fakeService(COMMUNITY_READY)
  dispose = render(
    () => <AppPackagesSection service={second.service} search="base64" />,
    document.body
  )
  await settle()
  expect(document.querySelector('[data-app-package="community.base64"]')).not.toBeNull()
  expect(document.querySelector('[data-app-package="dev.example.notes"]')).toBeNull()
  expect(text()).not.toContain('No apps to install')
})

test('an installed Community app that is not loaded can be uninstalled while Community is down', async () => {
  const { service } = fakeService({
    ...COMMUNITY_READY,
    sources: COMMUNITY_READY.sources.map((source) =>
      source.id === 'community' ? { ...source, status: 'unreachable' as const } : source
    ),
    apps: COMMUNITY_READY.apps
      .filter((app) => app.source === 'community')
      .map((app) => ({ ...app, installed: { version: '0.1.0', grants: [] } })),
  })
  dispose = render(() => <AppPackagesSection service={service} search="" />, document.body)
  await settle()
  const tile = document.querySelector('[data-app-package="community.base64"]')
  expect(tile?.textContent).toContain('Uninstall')
  expect(recordedDetails()).toContain("Community couldn't be reached.")
})

test('an app that changed on disk is read again while the library is open', async () => {
  const listeners = new Set<() => void>()
  let current: State = READY
  const states: State[] = []
  const { service } = fakeService(READY, {
    state: async () => current,
    onChanged: (listener) => {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
  })
  dispose = render(
    () => (
      <AppPackagesSection service={service} search="" onState={(state) => states.push(state)} />
    ),
    document.body
  )
  await settle()
  current = {
    ...READY,
    apps: [...READY.apps, { ...MINE, installed: { version: '0.1.0', grants: [] } }],
  }
  for (const listener of listeners) listener()
  await settle()
  expect(states.at(-1)?.apps.map((app) => app.id)).toContain('dev.me.scratch')
  dispose()
  expect(listeners.size).toBe(0)
})

test('a personal app that did not install is named with what to fix', async () => {
  const { service } = fakeService({
    ...READY,
    personalSkipped: [
      { folder: 'my-app', reason: 'manifest_invalid', detail: 'missing app/main.js' },
      { folder: 'notes', reason: 'adea_too_old' },
    ],
  })
  dispose = render(() => <AppPackagesSection service={service} search="" />, document.body)
  await settle()
  expect(recordedDetails()).toContain(
    'my-app: app/main.js is missing. notes: it needs a newer ADEA.'
  )
})

test('a verified app shows no warning', async () => {
  const { service } = fakeService(READY)
  dispose = render(() => <AppPackagesSection service={service} search="" />, document.body)
  await settle()
  expect(document.querySelector('[data-unverified]')).toBeNull()
  document.querySelector<HTMLButtonElement>('button[aria-label="Install Notes"]')!.click()
  await settle()
  expect(document.querySelector('[data-unverified-warning]')).toBeNull()
})

test('a pasted package link is staged, warned about and installed with its grants', async () => {
  const installed: string[] = []
  const { service, calls } = fakeService(READY, {
    load: async () => ['dev.me.scratch'],
  })
  dispose = render(
    () => (
      <AppPackagesSection service={service} search="" onInstalled={(id) => installed.push(id)} />
    ),
    document.body
  )
  await settle()
  button('Install from link')!.click()
  await settle()
  const input = document.querySelector<HTMLInputElement>('input[aria-label="App or catalog link"]')!
  input.value = 'https://example.dev/scratch.tar.gz'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  button('Add')!.click()
  await settle()
  expect(calls).toContainEqual(['addLink', 'https://example.dev/scratch.tar.gz'])
  expect(text()).toContain('Unverified app')
  expect(text()).toContain('From /home/me/scratch')
  expect(text()).toContain('Copy to the clipboard')
  button('Install')!.click()
  await settle()
  expect(calls).toContainEqual(['installStaged', 'tok-1', ['clipboard-write']])
  expect(installed).toEqual(['dev.me.scratch'])
  expect(recordedTitles()).toContain('Scratch was installed.')
})

const installNotes = () =>
  document.querySelector<HTMLButtonElement>('button[aria-label="Install Notes"]')!

test('closing Install from link drops the link still being read', async () => {
  const cancelled: string[] = []
  const answer = Promise.withResolvers<Awaited<ReturnType<Service['addLink']>>>()
  let cancels = 0
  const { service, calls } = fakeService(READY, {
    addLink: () => answer.promise,
    cancel: async () => void (cancels += 1),
    cancelLink: async (url) => void cancelled.push(url),
  })
  dispose = render(() => <AppPackagesSection service={service} search="" />, document.body)
  await settle()
  button('Install from link')!.click()
  await settle()
  const input = document.querySelector<HTMLInputElement>('input[aria-label="App or catalog link"]')!
  input.value = 'https://example.dev/scratch.tar.gz'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  button('Add')!.click()
  await settle()
  expect(installNotes().getAttribute('aria-disabled')).toBe('true')
  document.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Close"]')!.click()
  await settle()
  expect(installNotes().getAttribute('aria-disabled')).not.toBe('true')
  expect(cancels).toBe(1)
  expect(cancelled).toEqual(['https://example.dev/scratch.tar.gz'])
  answer.resolve({ kind: 'package', preview: { token: 'tok-1', app: MINE } })
  await settle()
  expect(document.querySelector('[data-step="consent"]')).toBeNull()
  expect(calls).toContainEqual(['discardStaged', 'tok-1'])
})

test('a picked folder is staged, and Cancel drops what was staged', async () => {
  const { service, calls } = fakeService(READY)
  dispose = render(() => <AppPackagesSection service={service} search="" />, document.body)
  await settle()
  button('Install from link')!.click()
  await settle()
  button('Choose folder')!.click()
  await settle()
  expect(calls).toContainEqual(['stageFolder'])
  expect(text()).toContain('Unverified app')
  button('Cancel')!.click()
  await settle()
  expect(calls).toContainEqual(['discardStaged', 'tok-2'])
  expect(document.querySelector('[data-step="consent"]')).toBeNull()
})

test('a catalog link is added as a source', async () => {
  const { service } = fakeService(READY, {
    addLink: async () => ({ kind: 'source', state: READY }),
  })
  dispose = render(() => <AppPackagesSection service={service} search="" />, document.body)
  await settle()
  button('Install from link')!.click()
  await settle()
  const input = document.querySelector<HTMLInputElement>('input[aria-label="App or catalog link"]')!
  input.value = 'https://example.dev/catalog.json'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  button('Add')!.click()
  await settle()
  expect(recordedTitles()).toContain('The catalog was added.')
})

test('an installed app that is loaded leaves the lists; the grid uninstalls it through controls', async () => {
  const removed: string[] = []
  let controls: import('../../src/app-packages-section').AppPackagesControls | undefined
  const states: State[] = []
  const { service, calls } = fakeService({
    ...COMMUNITY_READY,
    apps: COMMUNITY_READY.apps.map((app) =>
      app.id === 'community.base64' ? { ...app, installed: { version: '0.1.0', grants: [] } } : app
    ),
  })
  dispose = render(
    () => (
      <AppPackagesSection
        service={service}
        search=""
        isLoaded={(id) => id === 'community.base64'}
        onState={(state) => states.push(state)}
        controls={(given) => (controls = given)}
        onUninstalled={(id) => removed.push(id)}
      />
    ),
    document.body
  )
  await settle()
  expect(document.querySelector('[data-app-package="community.base64"]')).toBeNull()
  expect(text()).toContain('No community apps to install.')
  expect(states.at(-1)?.apps.find((app) => app.id === 'community.base64')?.installed).toBeDefined()
  controls!.uninstall('community.base64')
  await settle()
  expect(document.querySelector('[data-step="uninstall"]')).not.toBeNull()
  button('Uninstall and delete data')!.click()
  await settle()
  expect(calls).toContainEqual(['uninstall', 'community.base64', false])
  expect(removed).toEqual(['community.base64'])
  // Uninstalled, it is available again in Community.
  expect(document.querySelector('[data-app-package="community.base64"]')).not.toBeNull()
})

test('with listed off the lists hide, but installed tiles can still uninstall', async () => {
  let controls: import('../../src/app-packages-section').AppPackagesControls | undefined
  const { service } = fakeService({
    ...READY,
    apps: [{ ...NOTES, installed: { version: '1.0.0', grants: [] } }],
  })
  dispose = render(
    () => (
      <AppPackagesSection
        service={service}
        search=""
        listed={false}
        controls={(given) => (controls = given)}
      />
    ),
    document.body
  )
  await settle()
  expect(document.querySelector('[data-app-package]')).toBeNull()
  expect(text()).not.toContain('Install from link')
  controls!.uninstall('dev.example.notes')
  await settle()
  expect(text()).toContain('Uninstall Notes?')
})

test('the dialogs say how an app runs for its permissions, never that an unsandboxed one is confined', () => {
  const framed = { runtime: 'frame', verified: false } as const
  const confined = 'It can only do what you allow'
  const free = 'read and change your files, run commands and use the network'
  expect(appPackageSandboxCopy(framed, ['clipboard-write'])).toContain(confined)
  const unsandboxed = appPackageSandboxCopy(framed, ['project-files', 'unsandboxed'])
  expect(unsandboxed).not.toContain(confined)
  expect(unsandboxed).toContain(free)
  // Windows: outside the sandbox until it is set up, and for what its account can't serve yet.
  expect(appPackageSandboxCopy(framed, [], 'needs-setup')).toContain(free)
  expect(appPackageSandboxCopy(framed, [], 'unavailable')).toContain(free)
  expect(appPackageSandboxCopy(framed, ['config:aws'], 'ready')).toContain(free)
  expect(appPackageSandboxCopy(framed, ['clipboard-write'], 'ready')).toContain(confined)
  // The owner's own folder runs in the window, where no permission limits it.
  expect(appPackageSandboxCopy({ runtime: 'page', verified: false }, [])).toContain(
    'not in a sandbox'
  )
  expect(appPackageSandboxCopy({ runtime: 'page', verified: true }, [])).toBeUndefined()
})

test('a permission is worded as the shell grants it', () => {
  // `~/.ssh/config` and `known_hosts` only: no key and no sign-in.
  expect(appPermissionCopy('config:ssh-config')).toBe('Read your list of SSH hosts, not your keys')
  // Folders the background process may write to, and ones it only reads.
  expect(appPermissionCopy('config:aws')).toBe('Use and change your AWS settings and sign-in')
  expect(appPermissionCopy('config:docker')).toBe('Use your Docker settings and sign-in')
  expect(appPermissionCopy('unsandboxed')).toBe('Run its background process outside the sandbox')
})

test('install, update and access dialogs all say that an unsandboxed app is not confined', async () => {
  const monitor: AppPackage = {
    ...NOTES,
    id: 'dev.example.monitor',
    name: 'Monitor',
    verified: false,
    runtime: 'frame',
    permissions: ['unsandboxed'],
  }
  const free = "background process doesn't: it can read and change your files"
  const { service } = fakeService({ ...READY, apps: [monitor] })
  dispose = render(() => <AppPackagesSection service={service} search="" />, document.body)
  await settle()
  document.querySelector<HTMLButtonElement>('button[aria-label="Install Monitor"]')!.click()
  await settle()
  expect(document.querySelector('[data-step="consent"]')?.textContent).toContain(free)
  dispose()
  document.body.innerHTML = ''

  let controls: import('../../src/app-packages-section').AppPackagesControls | undefined
  const installed: AppPackage = {
    ...monitor,
    installed: { version: '0.9.0', grants: ['unsandboxed'] },
    installedPermissions: ['unsandboxed'],
    permissions: ['unsandboxed', 'notifications'],
    fullAccess: false,
    updateAvailable: true,
  }
  const second = fakeService(
    { ...READY, apps: [installed] },
    { setFullAccess: async () => ({ ...READY, apps: [installed] }) }
  )
  dispose = render(
    () => (
      <AppPackagesSection
        service={second.service}
        search=""
        controls={(next) => (controls = next)}
      />
    ),
    document.body
  )
  await settle()
  controls!.update(installed.id)
  await settle()
  expect(document.querySelector('[data-step="update-permissions"]')?.textContent).toContain(free)
  button('Cancel')!.click()
  await settle()
  controls!.access!(installed.id)
  await settle()
  expect(document.querySelector('[data-step="access"]')?.textContent).toContain(free)
})

test('a publisher trusted by one install is not asked about again for its next app', async () => {
  const base = { ...NOTES, verified: false, runtime: 'frame', publisherTrusted: false } as const
  const other: AppPackage = { ...base, id: 'dev.example.other', name: 'Other' }
  const { service } = fakeService(
    { ...READY, apps: [base, other] },
    {
      install: async () => ({
        ...READY,
        apps: [
          { ...base, publisherTrusted: true, installed: { version: '1.0.0', grants: [] } },
          { ...other, publisherTrusted: true },
        ],
      }),
    }
  )
  dispose = render(() => <AppPackagesSection service={service} search="" />, document.body)
  await settle()
  document.querySelector<HTMLButtonElement>('button[aria-label="Install Notes"]')!.click()
  await settle()
  button('Trust and install')!.click()
  await settle()
  document.querySelector<HTMLButtonElement>('button[aria-label="Install Other"]')!.click()
  await settle()
  expect(document.querySelector('[data-trust-publisher]')).toBeNull()
  expect(button('Trust and install')).toBeUndefined()
})

test('switching Full access keeps the open access dialog, and its focus, and runs the app that way', async () => {
  let loads = 0
  let controls: import('../../src/app-packages-section').AppPackagesControls | undefined
  const app: AppPackage = {
    ...NOTES,
    runtime: 'frame',
    installed: { version: '1.0.0', grants: [] },
    fullAccess: false,
  }
  const { service } = fakeService(
    { ...READY, apps: [app] },
    {
      setFullAccess: async (_id, on) => ({
        ...READY,
        apps: [{ ...app, runtime: 'page', fullAccess: on }],
      }),
      load: async () => {
        loads += 1
        return [app.id]
      },
    }
  )
  dispose = render(
    () => <AppPackagesSection service={service} search="" controls={(next) => (controls = next)} />,
    document.body
  )
  await settle()
  controls!.access!(app.id)
  await settle()
  const dialog = document.querySelector('[data-step="access"]')!
  const toggle = dialog.querySelector<HTMLElement>('[aria-label="Full access for Notes"]')!
  toggle.click()
  await settle()
  expect(document.querySelector('[data-step="access"]')).toBe(dialog)
  expect(toggle.isConnected).toBe(true)
  expect(loads).toBe(1)
  expect(recordedTitles()).toContain('Notes has Full access.')
})

test('what an update was refused is listed with its access, and can be allowed there', async () => {
  let controls: import('../../src/app-packages-section').AppPackagesControls | undefined
  const app: AppPackage = {
    ...NOTES,
    runtime: 'frame',
    installed: { version: '1.0.0', grants: ['clipboard-write'] },
    installedPermissions: ['clipboard-write', 'network:api.example.dev'],
    fullAccess: false,
  }
  const allowed: unknown[] = []
  const { service, calls } = fakeService(
    { ...READY, apps: [app] },
    {
      setFullAccess: async () => READY,
      setGrants: async (id, grants) => {
        allowed.push(id, grants)
        return { ...READY, apps: [{ ...app, installed: { version: '1.0.0', grants } }] }
      },
    }
  )
  dispose = render(
    () => <AppPackagesSection service={service} search="" controls={(next) => (controls = next)} />,
    document.body
  )
  await settle()
  controls!.access!(app.id)
  await settle()
  const refused = document.querySelector('[data-refused]')!
  expect(refused.querySelector('ul')!.textContent).toBe('Connect to api.example.dev')
  refused.querySelector('button')!.click()
  await settle()
  expect(allowed).toEqual([app.id, ['clipboard-write', 'network:api.example.dev']])
  expect(calls).toContainEqual(['load'])
  expect(document.querySelector('[data-refused]')).toBeNull()
  expect(document.querySelector('[aria-label="Notes granted permissions"]')!.textContent).toContain(
    'Connect to api.example.dev'
  )
})

test('an update reports an update, never an install that would turn the app on again', async () => {
  let controls: import('../../src/app-packages-section').AppPackagesControls | undefined
  const app: AppPackage = {
    ...NOTES,
    installed: { version: '0.9.0', grants: [] },
    updateAvailable: true,
  }
  const { service } = fakeService({ ...READY, apps: [app] })
  const events: string[][] = []
  dispose = render(
    () => (
      <AppPackagesSection
        service={service}
        search=""
        controls={(next) => (controls = next)}
        onInstalled={(id) => events.push(['installed', id])}
        onUpdated={(id) => events.push(['updated', id])}
      />
    ),
    document.body
  )
  await settle()
  controls!.update(app.id)
  await settle()
  controls!.updateAll()
  await settle()
  expect(events).toEqual([
    ['updated', app.id],
    ['updated', app.id],
  ])
})

/** Installs Notes from the list on a shell where no app loads; the ids reported as installed. */
async function installUnloaded(state: State) {
  const { service } = fakeService(state, { load: async () => [] })
  const events: string[] = []
  dispose = render(
    () => <AppPackagesSection service={service} search="" onInstalled={(id) => events.push(id)} />,
    document.body
  )
  await settle()
  document.querySelector<HTMLButtonElement>('button[aria-label="Install Notes"]')!.click()
  await settle()
  button('Install')!.click()
  await settle()
  dispose()
  document.body.innerHTML = ''
  return events
}

test('an install that did not start says so, and one in safe mode says it stays off', async () => {
  expect(await installUnloaded(READY)).toEqual([NOTES.id])
  expect(recordedTitles()).toEqual(["Notes was installed, but it couldn't start."])
  clearRecordedToasts()
  expect(await installUnloaded({ ...READY, safeMode: { on: true, forced: false } })).toEqual([
    NOTES.id,
  ])
  expect(recordedTitles()).toContain('Notes was installed. It stays off while safe mode is on.')
})

test('an installed app whose files are damaged says so instead of looking fine', async () => {
  const app: AppPackage = { ...NOTES, installed: { version: '1.0.0', grants: [] }, damaged: true }
  const { service } = fakeService({ ...READY, apps: [app] })
  dispose = render(() => <AppPackagesSection service={service} search="" />, document.body)
  await settle()
  expect(document.body.textContent).toContain('Damaged. Reinstall it.')
  expect(document.body.textContent).not.toContain('Installed 1.0.0')
})

test('a running download can be cancelled from its tile, without an error', async () => {
  const refused = Promise.withResolvers<State>()
  let current: State = READY
  const cancelled: unknown[] = []
  const { service } = fakeService(READY, {
    state: async () => current,
    install: () => {
      current = { ...READY, apps: [{ ...NOTES, progress: { bytes: 1, total: 100 } }] }
      return refused.promise
    },
    cancel: async (id) => {
      cancelled.push(id)
      current = READY
      refused.reject(new Error('cancelled'))
    },
  })
  dispose = render(() => <AppPackagesSection service={service} search="" />, document.body)
  await settle()
  document.querySelector<HTMLButtonElement>(INSTALL)!.click()
  await settle()
  button('Install')!.click()
  await until(() => document.querySelector('[aria-label="Cancel Notes"]') !== null)
  document.querySelector<HTMLButtonElement>('[aria-label="Cancel Notes"]')!.click()
  await until(() => document.querySelector(INSTALL) !== null)
  expect(cancelled).toEqual([NOTES.id])
  expect(recordedTitles()).toEqual([])
})

test('a package link being read can be cancelled in its dialog', async () => {
  const refused = Promise.withResolvers<never>()
  const cancelled: unknown[] = []
  const { service } = fakeService(READY, {
    addLink: () => refused.promise,
    cancel: async (id) => {
      cancelled.push(id)
      refused.reject(new Error('cancelled'))
    },
  })
  dispose = render(() => <AppPackagesSection service={service} search="" />, document.body)
  await settle()
  button('Install from link')!.click()
  await settle()
  const input = document.querySelector<HTMLInputElement>('input[aria-label="App or catalog link"]')!
  input.value = 'https://example.dev/app.tar.gz'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  input.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await settle()
  button('Cancel')!.click()
  await settle()
  expect(cancelled).toEqual([undefined])
  expect(button('Add')).toBeDefined()
  expect(recordedTitles()).toEqual([])
})

const INSTALL = 'button[aria-label="Install Notes"]'

test('an install started before the library was left and opened again is followed to its end', async () => {
  const downloading = { ...NOTES, progress: { bytes: 60, total: 100 } }
  let current: State = { ...READY, apps: [downloading] }
  const { service } = fakeService(current, {
    state: async () => current,
    refresh: async () => current,
  })
  const ticks = new Set<() => void>()
  const every = spyOn(globalThis, 'setInterval').mockImplementation(((tick: () => void) => {
    ticks.add(tick)
    return tick
  }) as unknown as typeof setInterval)
  const clear = spyOn(globalThis, 'clearInterval').mockImplementation(((tick: () => void) => {
    ticks.delete(tick)
  }) as unknown as typeof clearInterval)
  try {
    dispose = render(() => <AppPackagesSection service={service} search="" />, document.body)
    await settle()
    expect(document.body.textContent).toContain('Downloading 60%')
    expect(document.querySelector(INSTALL)!.getAttribute('aria-disabled')).toBe('true')

    current = { ...READY, apps: [{ ...NOTES, installed: { version: '1.0.0', grants: [] } }] }
    for (const tick of ticks) tick()
    await settle()
    expect(document.body.textContent).not.toContain('Downloading')
    expect(document.querySelector(INSTALL)).toBeNull()
    expect(ticks.size).toBe(0)
  } finally {
    every.mockRestore()
    clear.mockRestore()
  }
})

test('an update says the app was updated, or that its new version did not start', async () => {
  let controls: import('../../src/app-packages-section').AppPackagesControls | undefined
  const app: AppPackage = {
    ...NOTES,
    installed: { version: '0.0.9', grants: [] },
    updateAvailable: true,
  }
  let loads: readonly string[] = [app.id]
  const { service } = fakeService({ ...READY, apps: [app] }, { load: async () => loads })
  dispose = render(
    () => <AppPackagesSection service={service} search="" controls={(next) => (controls = next)} />,
    document.body
  )
  await settle()
  controls!.update(app.id)
  await settle()
  expect(recordedTitles()).toEqual(['Notes was updated.'])
  clearRecordedToasts()
  loads = []
  controls!.update(app.id)
  await settle()
  expect(recordedTitles()).toEqual(["Notes was updated, but it couldn't start."])
  clearRecordedToasts()
  controls!.updateAll()
  await settle()
  expect(recordedTitles()).toContain("Updated, but couldn't start: Notes.")
})

test('while the catalogs are still being read, installed apps can be managed and nothing is called missing', async () => {
  let controls: import('../../src/app-packages-section').AppPackagesControls | undefined
  const { promise, resolve } = Promise.withResolvers<State>()
  const mine: AppPackage = { ...MINE, installed: { version: '0.1.0', grants: [] } }
  const before: State = {
    sources: [{ ...COMMUNITY_READY.sources[1]!, status: 'not_checked' }],
    apps: [mine],
    revoked: [],
  }
  const { service } = fakeService(before, { refresh: () => promise })
  dispose = render(
    () => <AppPackagesSection service={service} search="" controls={(next) => (controls = next)} />,
    document.body
  )
  await settle()
  expect(document.querySelector('[data-app-packages-reading]')).not.toBeNull()
  expect(recordedDetails()).toBe('')
  expect(button('Install from link')).toBeDefined()
  controls!.uninstall(mine.id)
  await settle()
  expect(document.querySelector('[data-step="uninstall"]')).not.toBeNull()
  resolve({ ...before, sources: [{ ...before.sources[0]!, status: 'unreachable' }] })
  await settle()
  expect(document.querySelector('[data-app-packages-reading]')).toBeNull()
  expect(recordedDetails()).toContain("Community couldn't be reached")
})

test('a refused link keeps the focus in its field', async () => {
  const { service } = fakeService(READY, {
    addLink: async () => {
      throw new Error('unreachable')
    },
  })
  dispose = render(() => <AppPackagesSection service={service} search="" />, document.body)
  await settle()
  button('Install from link')!.click()
  await settle()
  const input = document.querySelector<HTMLInputElement>('input[aria-label="App or catalog link"]')!
  input.value = 'https://example.dev/app.tar.gz'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  let disabled = false
  const observer = new MutationObserver(() => (disabled ||= input.disabled))
  observer.observe(input, { attributes: true })
  input.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await settle()
  observer.disconnect()
  expect(recordedTitles()).toEqual(["The app source couldn't be reached. Try again."])
  // A disabled field loses the focus, and nothing gives it back.
  expect(disabled).toBe(false)
})

const tile = () => document.querySelector('[data-app-package="dev.example.notes"]')!

test('installing an app keeps keyboard focus on its tile, and uninstalling it does not lose focus', async () => {
  const { service } = fakeService(READY)
  dispose = render(() => <AppPackagesSection service={service} search="" />, document.body)
  await settle()
  const painted = async () => {
    await settle()
    await new Promise((resolve) => requestAnimationFrame(resolve))
    await settle()
  }
  const press = async (control: HTMLButtonElement) => {
    control.focus()
    control.click()
    await painted()
  }
  await press(document.querySelector<HTMLButtonElement>('button[aria-label="Install Notes"]')!)
  await press(button('Install')!)
  expect(tile().contains(document.activeElement)).toBe(true)
  // Every installed app has an Uninstall: its name says which.
  await press(document.querySelector<HTMLButtonElement>('button[aria-label="Uninstall Notes"]')!)
  await press(
    [...document.querySelectorAll<HTMLButtonElement>('button')]
      .filter((candidate) => candidate.textContent?.trim() === 'Uninstall')
      .at(-1)!
  )
  expect(document.activeElement).not.toBe(document.body)
})

test('turning safe mode on says so once', async () => {
  let on = false
  const { service } = fakeService(READY, {
    setSafeMode: async (next) => {
      on = next
      return { ...READY, safeMode: { on } }
    },
    state: async () => ({ ...READY, safeMode: { on } }),
    refresh: async () => ({ ...READY, safeMode: { on } }),
  })
  dispose = render(() => <AppPackagesSection service={service} search="" />, document.body)
  await settle()
  button('Safe mode')!.click()
  await settle()
  expect(button('Turn off safe mode')).toBeDefined()
  expect(recordedTitles()).toEqual([
    'Safe mode is on. Restart ADEA to clear anything those apps left running.',
  ])

  // Opening the Library again with it still on says why the apps are off.
  dispose()
  clearRecordedToasts()
  dispose = render(() => <AppPackagesSection service={service} search="" />, document.body)
  await settle()
  expect(recordedTitles()).toEqual(['Safe mode is on: apps you added or downloaded are off.'])
})

test('switching Full access keeps its dialog and keyboard focus in place', async () => {
  let state: State = {
    ...READY,
    apps: [{ ...NOTES, runtime: 'frame', installed: { version: '1.0.0', grants: [] } }],
  }
  const { service } = fakeService(state, {
    setFullAccess: async (id, on) => {
      state = {
        ...state,
        apps: state.apps.map((app) => (app.id === id ? { ...app, fullAccess: on } : app)),
      }
      return state
    },
  })
  let controls: import('../../src/app-packages-section').AppPackagesControls | undefined
  dispose = render(
    () => <AppPackagesSection service={service} search="" controls={(next) => (controls = next)} />,
    document.body
  )
  await settle()
  controls!.access!('dev.example.notes')
  await settle()
  const dialog = document.querySelector('[role="dialog"]')!
  const toggle = dialog.querySelector<HTMLInputElement>('input')!
  // What it means is read with the switch, not only shown beside it.
  expect(
    document.getElementById(toggle.getAttribute('aria-describedby') ?? '')?.textContent
  ).toContain('access')
  toggle.focus()
  toggle.click()
  await settle()
  expect(toggle.isConnected).toBe(true)
  expect(toggle.checked).toBe(true)
  expect(document.activeElement).toBe(toggle)
})

test('a link that cannot be added keeps keyboard focus in the field', async () => {
  const answer = Promise.withResolvers<never>()
  const { service } = fakeService(READY, { addLink: () => answer.promise })
  dispose = render(() => <AppPackagesSection service={service} search="" />, document.body)
  await settle()
  button('Install from link')!.click()
  await settle()
  const input = document.querySelector<HTMLInputElement>('input[aria-label="App or catalog link"]')!
  input.value = 'https://example.dev/app'
  input.dispatchEvent(new InputEvent('input', { bubbles: true }))
  await settle()
  input.focus()
  input.form!.requestSubmit()
  await settle()
  // A native `disabled` would drop the focus; the browser does so, the test DOM does not.
  expect(input.disabled).toBe(false)
  expect(input.readOnly).toBe(true)
  answer.reject(new Error('offline'))
  await settle()
  expect(input.readOnly).toBe(false)
  expect(document.activeElement).toBe(input)
})

test('an update that takes its button away leaves keyboard focus on the app', async () => {
  let state: State = {
    ...READY,
    apps: [
      {
        ...NOTES,
        updateAvailable: true,
        installed: { version: '0.9.0', grants: NOTES.permissions },
      },
    ],
  }
  const { service } = fakeService(state, {
    update: async () => {
      state = { ...state, apps: state.apps.map((app) => ({ ...app, updateAvailable: false })) }
      return state
    },
  })
  dispose = render(() => <AppPackagesSection service={service} search="" />, document.body)
  await settle()
  const update = document.querySelector<HTMLButtonElement>('button[aria-label="Update Notes"]')!
  update.focus()
  update.click()
  await settle()
  await new Promise((resolve) => requestAnimationFrame(resolve))
  expect(update.isConnected).toBe(false)
  expect(tile().contains(document.activeElement)).toBe(true)
})
