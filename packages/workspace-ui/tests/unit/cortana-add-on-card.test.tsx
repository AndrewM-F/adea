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

/** A fake host: each call is recorded, and install, activate and uninstall move its state. */
function fakeService(initial: State, overrides: Partial<Service> = {}) {
  let state = initial
  let mapped: string | null = null
  const calls: unknown[][] = []
  const service: Service = {
    state: async () => state,
    review: async () => (calls.push(['review']), RELEASE),
    install: async (release, approved) => {
      calls.push(['install', release.tag, approved])
      state = { ...state, availability: 'installed', version: release.version }
    },
    update: async (release, approved) => {
      calls.push(['update', release.tag, approved])
      state = { ...state, version: release.version }
    },
    mapping: async () => ({ projectId: mapped, suggestedProjectId: 'default' }),
    activate: async (projectId) => {
      calls.push(['activate', projectId])
      mapped = projectId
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

test('when the shell reports no published release key, Install is unavailable and says why', async () => {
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

const projectInput = () => document.querySelector<HTMLInputElement>('#cortana-add-on-project')
const typeProject = (value: string) => {
  const input = projectInput()!
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

test('Activate maps this workspace to the Cortana project the owner names', async () => {
  const { service, calls } = fakeService({ availability: 'installed', releaseKeyPublished: true })
  await mount(service)
  expect(text()).toContain('Cortana project for this workspace')
  expect(projectInput()?.value).toBe('default')
  expect(button('Activate')?.disabled).toBe(false)

  // Only ids Cortana accepts can be submitted.
  typeProject('my notes/work')
  await settle()
  expect(projectInput()?.getAttribute('aria-invalid')).toBe('true')
  expect(button('Activate')?.disabled).toBe(true)

  typeProject('work-notes')
  await settle()
  button('Activate')!.click()
  await settle()
  expect(calls).toEqual([['activate', 'work-notes']])
  expect(text()).toContain('Active')
  expect(document.querySelector('[data-mapped-project]')?.textContent).toBe(
    'This workspace uses the Cortana project work-notes.'
  )
  expect(projectInput()).toBeNull()
})

test('Deactivate keeps the mapping, so Activate starts from the same project', async () => {
  const { service, calls } = fakeService({ availability: 'installed', releaseKeyPublished: true })
  await mount(service)
  typeProject('work-notes')
  await settle()
  button('Activate')!.click()
  await settle()
  button('Deactivate')!.click()
  await settle()
  expect(text()).toContain('Turned off')
  expect(projectInput()?.value).toBe('work-notes')
  button('Activate')!.click()
  await settle()
  expect(calls).toEqual([['activate', 'work-notes'], ['deactivate'], ['activate', 'work-notes']])
})

test('a refused activation is explained and leaves the add-on as it was', async () => {
  const { service } = fakeService(
    { availability: 'installed', releaseKeyPublished: true },
    {
      activate: async () => {
        throw new Error('start_failed')
      },
    }
  )
  await mount(service)
  button('Activate')!.click()
  await settle()
  expect(document.querySelector('[role="alert"]')?.textContent).toBe(
    "Cortana didn't start. Nothing changed. Try again."
  )
  expect(text()).toContain('Installed')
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
  expect(button('Check for update')).toBeUndefined()
  button('Uninstall')!.click()
  await settle()
  expect(button('Choose export folder')).toBeUndefined()
  expect(button('Export and uninstall')).toBeUndefined()
  button('Uninstall')!.click()
  await settle()
  expect(calls).toEqual([['uninstall', null]])
})

test('Check for update offers a newer release with its permissions, then updates in place', async () => {
  const { service, calls } = fakeService({
    availability: 'active',
    releaseKeyPublished: true,
    version: '1.2.2',
  })
  await mount(service)
  button('Check for update')!.click()
  await settle()
  expect(document.querySelector('[data-step="update"]')?.textContent).toContain(
    'Update Cortana from 1.2.2 to 1.2.3'
  )
  expect(text()).toContain("Cortana's memory, sources and projects stay.")
  const items = [...document.querySelectorAll('[aria-label="Cortana permissions"] li')].map(
    (item) => item.textContent
  )
  expect(items).toEqual(PERMISSIONS.map((permission) => addOnPermissionCopy[permission]!))
  button('Allow and update')!.click()
  await settle()
  expect(calls).toEqual([['review'], ['update', 'v1.2.3', PERMISSIONS]])
  expect(document.querySelector('[role="status"]')?.textContent).toBe(
    'Cortana was updated to 1.2.3. Its memory and projects were kept.'
  )
  expect(text()).toContain('Active')
  expect(document.querySelector('[data-step="update"]')).toBeNull()
})

test('Check for update says so when the installed release is the newest; Cancel changes nothing', async () => {
  const current = fakeService({
    availability: 'installed',
    releaseKeyPublished: true,
    version: '1.2.3',
  })
  await mount(current.service)
  button('Check for update')!.click()
  await settle()
  expect(document.querySelector('[role="status"]')?.textContent).toBe(
    'Cortana 1.2.3 is the newest version.'
  )
  expect(document.querySelector('[data-step="update"]')).toBeNull()
  expect(current.calls).toEqual([['review']])
  dispose?.()
  document.body.innerHTML = ''

  const older = fakeService({
    availability: 'disabled',
    releaseKeyPublished: true,
    version: '1.0.0',
  })
  await mount(older.service)
  button('Check for update')!.click()
  await settle()
  button('Cancel')!.click()
  await settle()
  expect(document.querySelector('[data-step="update"]')).toBeNull()
  expect(older.calls).toEqual([['review']])
})

test('a refused or rolled-back update is explained', async () => {
  for (const [code, copy] of [
    [
      'update_rolled_back',
      "The new Cortana didn't start, so the previous version was put back. Its memory and projects are unchanged.",
    ],
    ['update_not_newer', 'This Cortana is already as new as the release on your update channel.'],
    ['asset_mismatch', "The download didn't match the signed release. Nothing was installed."],
  ]) {
    const { service } = fakeService(
      { availability: 'active', releaseKeyPublished: true, version: '1.2.2' },
      {
        update: async () => {
          throw new Error(code)
        },
      }
    )
    await mount(service)
    button('Check for update')!.click()
    await settle()
    button('Allow and update')!.click()
    await settle()
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(copy)
    expect(text()).toContain('Active')
    dispose?.()
    document.body.innerHTML = ''
  }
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
