import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('solid-js/web')
const { CortanaAddOnCard } = await import('../../src/cortana-add-on-card')
const { AppLibraryPage } = await import('../../src/app-library-page')
const { addOnPermissionCopy } = await import('../../src/cortana-add-on')
const { defaultRailPreferences } = await import('../../src/rail-preferences')
type Service = import('../../src/cortana-add-on').CortanaAddOnLibraryService
type State = import('../../src/cortana-add-on').CortanaAddOnLibraryState
type Lane = import('../../src/cortana-add-on').CortanaAddOnLane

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
const installButton = () =>
  document.querySelector<HTMLButtonElement>('button[aria-label^="Install Cortana"]')

const PERMISSIONS = [
  'context-read',
  'memory-propose',
  'memory-write-approved',
  'loopback-service',
  'supervised-process',
  'connector-egress',
]
const RELEASE = { tag: 'v1.2.3', version: '1.2.3', requestedPermissions: PERMISSIONS }
const LANE: Lane = {
  workspaceId: 'ws-1',
  projectId: 'proj-1',
  scopeDigest: `sha256:${'a'.repeat(64)}`,
  approvedBy: 'owner-1',
}

/** A fake host: each call is recorded, and install, activate and uninstall move its state. */
function fakeService(initial: State, overrides: Partial<Service> = {}) {
  let state = initial
  const calls: unknown[][] = []
  const service: Service = {
    state: async () => state,
    review: async () => (calls.push(['review']), RELEASE),
    install: async (release, approved) => {
      calls.push(['install', release.tag, approved])
      state = { ...state, availability: 'installed' }
    },
    activate: async (lanes) => {
      calls.push(['activate', lanes])
      state = { ...state, availability: 'active' }
    },
    deactivate: async () => {
      calls.push(['deactivate'])
      state = { ...state, availability: 'disabled' }
    },
    pickExportFolder: async () => (calls.push(['pick']), '/Users/me/Backups'),
    uninstall: async (folder) => {
      calls.push(['uninstall', folder])
      state = { ...state, availability: 'not_installed' }
      return { exportedTo: folder && `${folder}/cortana-memory-20261031T120000Z.json` }
    },
    ...overrides,
  }
  return { service, calls }
}

const mount = async (service: Service) => {
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(() => <CortanaAddOnCard service={service} />, root)
  await settle()
}

test('until the release key is published, Install is unavailable and says why', async () => {
  const { service, calls } = fakeService({
    availability: 'not_installed',
    releaseKeyPublished: false,
  })
  await mount(service)
  expect(text()).toContain("Not available yet: the release key isn't published.")
  expect(installButton()?.getAttribute('aria-disabled')).toBe('true')
  installButton()?.click()
  await settle()
  expect(calls).toEqual([])
})

test('Install shows the signed manifest’s permissions, then installs what the owner allowed', async () => {
  const { service, calls } = fakeService({
    availability: 'not_installed',
    releaseKeyPublished: true,
  })
  await mount(service)
  expect(text()).toContain('Not installed')
  installButton()!.click()
  await settle()
  expect(text()).toContain('Cortana 1.2.3 will be able to:')
  const items = [...document.querySelectorAll('[aria-label="Cortana permissions"] li')].map(
    (item) => item.textContent
  )
  expect(items).toEqual(PERMISSIONS.map((permission) => addOnPermissionCopy[permission]!))
  button('Allow and install')!.click()
  await settle()
  expect(calls).toEqual([['review'], ['install', 'v1.2.3', PERMISSIONS]])
  expect(text()).toContain('Installed')
})

test('a refused release is explained, and nothing is installed', async () => {
  for (const [code, copy] of [
    ['untrusted_key', "Not available yet: the release key isn't published."],
    ['asset_missing', 'No Cortana release is available for this computer yet.'],
    ['asset_mismatch', "The download didn't match the signed release. Nothing was installed."],
  ]) {
    const { service, calls } = fakeService(
      { availability: 'not_installed', releaseKeyPublished: true },
      {
        review: async () => {
          throw new Error(code)
        },
      }
    )
    await mount(service)
    installButton()!.click()
    await settle()
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(copy)
    expect(button('Allow and install')).toBeUndefined()
    expect(calls).toEqual([])
    dispose?.()
    document.body.innerHTML = ''
  }
})

test('Activate stays off until lanes exist, then activates them; Deactivate turns it off', async () => {
  const waiting = fakeService({ availability: 'installed', releaseKeyPublished: true })
  await mount(waiting.service)
  expect(text()).toContain('Activate needs each workspace mapped to a Cortana project.')
  expect(button('Activate')?.disabled).toBe(true)
  dispose?.()
  document.body.innerHTML = ''

  const ready = fakeService(
    { availability: 'installed', releaseKeyPublished: true },
    { lanes: () => [LANE] }
  )
  await mount(ready.service)
  expect(text()).not.toContain('Activate needs')
  button('Activate')!.click()
  await settle()
  expect(text()).toContain('Active')
  button('Deactivate')!.click()
  await settle()
  expect(ready.calls).toEqual([['activate', [LANE]], ['deactivate']])
  expect(text()).toContain('Turned off')
})

test('Uninstall offers the memory export first, into the folder the owner picks', async () => {
  const { service, calls } = fakeService({ availability: 'active', releaseKeyPublished: true })
  await mount(service)
  button('Uninstall')!.click()
  await settle()
  expect(button('Choose export folder')).toBeDefined()
  expect(button('Export and uninstall')?.disabled).toBe(true)
  button('Choose export folder')!.click()
  await settle()
  expect(text()).toContain('/Users/me/Backups')
  button('Export and uninstall')!.click()
  await settle()
  expect(calls).toEqual([['pick'], ['uninstall', '/Users/me/Backups']])
  expect(document.querySelector('[role="status"]')?.textContent).toBe(
    'Cortana was removed. Its memory is saved in /Users/me/Backups/cortana-memory-20261031T120000Z.json.'
  )
  expect(text()).toContain('Not installed')
})

test('the owner can uninstall without an export; a failed export removes nothing', async () => {
  const declined = fakeService({ availability: 'installed', releaseKeyPublished: true })
  await mount(declined.service)
  button('Uninstall')!.click()
  await settle()
  button('Uninstall without export')!.click()
  await settle()
  expect(declined.calls).toEqual([['uninstall', null]])
  expect(document.querySelector('[role="status"]')?.textContent).toBe('Cortana was removed.')
  dispose?.()
  document.body.innerHTML = ''

  const failing = fakeService(
    { availability: 'installed', releaseKeyPublished: true },
    {
      uninstall: async () => {
        throw new Error('export_failed')
      },
    }
  )
  await mount(failing.service)
  button('Uninstall')!.click()
  await settle()
  button('Choose export folder')!.click()
  await settle()
  button('Export and uninstall')!.click()
  await settle()
  expect(document.querySelector('[role="alert"]')?.textContent).toBe(
    "Cortana's memory couldn't be exported. Nothing was removed."
  )
  expect(text()).toContain('Installed')
})

test('damaged files can only be removed, without an export', async () => {
  const { service, calls } = fakeService({ availability: 'corrupt', releaseKeyPublished: true })
  await mount(service)
  expect(text()).toContain('Damaged')
  expect(button('Activate')).toBeUndefined()
  button('Uninstall')!.click()
  await settle()
  expect(button('Choose export folder')).toBeUndefined()
  expect(button('Export and uninstall')).toBeUndefined()
  button('Uninstall')!.click()
  await settle()
  expect(calls).toEqual([['uninstall', null]])
})

test('the App Library lists Cortana under Add-ons only where the host offers it', async () => {
  const page = (cortanaAddOn?: Service) => {
    const root = document.createElement('div')
    document.body.append(root)
    dispose = render(
      () => (
        <AppLibraryPage
          focusSearchRequest={0}
          focusSearchRequestHandled={0}
          onFocusSearchRequestHandled={() => {}}
          preferences={defaultRailPreferences}
          onReorder={() => ''}
          onSetEnabled={() => {}}
          onOpen={() => {}}
          onReset={() => {}}
          cortanaAddOn={cortanaAddOn}
        />
      ),
      root
    )
  }
  page()
  await settle()
  expect(document.querySelector('[data-add-on="cortana"]')).toBeNull()
  dispose?.()
  document.body.innerHTML = ''

  page(fakeService({ availability: 'not_installed', releaseKeyPublished: false }).service)
  await settle()
  expect(document.querySelector('#workspace-app-library-add-ons')?.textContent).toBe('Add-ons')
  expect(document.querySelector('[data-add-on="cortana"]')).not.toBeNull()
})
