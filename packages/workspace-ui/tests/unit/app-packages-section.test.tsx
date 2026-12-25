import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { recordedTitles, recordedToasts, clearRecordedToasts } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { AppPackagesSection } = await import('../../src/app-packages-section')
const { appPackageFailureCopy, appPermissionCopy, formatAppSize } =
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
    revoked: [{ id: 'dev.example.old', reason: 'security issue' }],
  })
  dispose = render(() => <AppPackagesSection service={service} search="zzz" />, document.body)
  await settle()
  expect(recordedDetails()).toContain('Team apps needs a token.')
  expect(recordedDetails()).toContain(
    'dev.example.old was removed by its publisher: security issue.'
  )
  expect(text()).toContain('No apps to install match this search.')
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
