import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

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
  source: 'adea',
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
    startSidecar: async () => ({ status: 'unavailable' }),
    project: async () => undefined,
    ...overrides,
  }
  return { service, calls }
}

const READY: State = {
  sources: [{ id: 'adea', name: 'ADEA', kind: 'built-in', status: 'ready', needsToken: false }],
  apps: [NOTES],
  revoked: [],
}

test('reads the catalogs when it renders, and lists apps with their size', async () => {
  const { service, calls } = fakeService(READY)
  dispose = render(() => <AppPackagesSection service={service} search="" />, document.body)
  await settle()
  expect(calls).toEqual([['refresh']])
  expect(text()).toContain('Get more apps')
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
  expect(calls).toContainEqual(['install', 'adea', 'dev.example.notes', NOTES.permissions])
  expect(calls).toContainEqual(['load'])
  expect(installed).toEqual(['dev.example.notes'])
  expect(text()).toContain('Notes was installed.')
  expect(text()).toContain('Installed 1.0.0')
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
  button('Uninstall, keep data')!.click()
  await settle()
  expect(calls).toContainEqual(['uninstall', 'dev.example.notes', true])
  expect(calls).toContainEqual(['unload', 'dev.example.notes'])
  expect(removed).toEqual(['dev.example.notes'])
  expect(text()).toContain('Its data was kept.')
})

test('a refusal shows plain copy and changes nothing', async () => {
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
  expect(text()).toContain("The download didn't match the signed app list.")
})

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
  expect(text()).toContain('Team apps needs a token.')
  expect(text()).toContain('dev.example.old was removed by its publisher: security issue.')
  expect(text()).toContain('No apps to install match this search.')
})

test('copy helpers', () => {
  expect(appPermissionCopy('mcp-server')).toBe('Offer tools to your agents')
  expect(appPermissionCopy('network:x.dev')).toBe('Connect to x.dev')
  expect(appPackageFailureCopy('whatever')).toBe("That didn't work. Nothing changed. Try again.")
  expect(formatAppSize(512)).toBe('512 B')
  expect(formatAppSize(4096)).toBe('4 KB')
})
