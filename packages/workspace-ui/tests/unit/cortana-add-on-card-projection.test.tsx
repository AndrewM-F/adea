// Cortana add-on card: project-id validation runs once per edit, and a refresh returning fresh
// equal state objects leaves the card alone while a changed state still redraws it.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { CortanaAddOnCard } = await import('../../src/cortana-add-on-card')
const { CORTANA_PROJECT_ID } = await import('../../src/cortana-add-on')
const { promisesSettled, until } = await import('./until')

type Service = import('../../src/cortana-add-on').CortanaAddOnLibraryService
type State = import('../../src/cortana-add-on').CortanaAddOnLibraryState

const counted = <T extends object>(value: T, bump: () => void): T =>
  new Proxy(value, {
    get(target, property, receiver) {
      if (typeof property === 'string') bump()
      return Reflect.get(target, property, receiver)
    },
  })

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

function makeService(options?: { onState?: () => void; onMapping?: () => void }) {
  const state: {
    availability: State['availability']
    releaseKeyPublished: boolean
    version: string
  } = { availability: 'installed', releaseKeyPublished: true, version: '1.2.3' }
  const mapping = { projectId: null as string | null, suggestedProjectId: 'default' }
  const calls: unknown[][] = []
  const service: Service = {
    state: async () => {
      options?.onState?.()
      calls.push(['state'])
      return { ...state }
    },
    mapping: async () => {
      options?.onMapping?.()
      calls.push(['mapping'])
      return { ...mapping }
    },
    review: async () => {
      calls.push(['review'])
      return { tag: 'v1.2.3', version: '1.2.3', requestedPermissions: ['context-read'] }
    },
    install: async () => {},
    update: async () => {},
    reinstall: async () => ({ keptAt: '/tmp/kept' }),
    activate: async (projectId) => {
      calls.push(['activate', projectId])
      mapping.projectId = projectId
      state.availability = 'active'
    },
    deactivate: async () => {
      state.availability = 'disabled'
    },
    pickExportFolder: async () => null,
    uninstall: async () => ({ exportedTo: null }),
  }
  return { service, state, calls }
}

async function mount(service: Service) {
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(() => <CortanaAddOnCard service={service} />, root)
  return root
}

const input = (root: HTMLElement) =>
  root.querySelector<HTMLInputElement>('#cortana-add-on-project')!
const button = (root: HTMLElement, text: string) =>
  [...root.querySelectorAll<HTMLButtonElement>('button')].find(
    (candidate) => candidate.textContent?.trim() === text
  )!

test('typing a project id validates each new value once and keeps invalid ids unsubmittable', async () => {
  const { service, calls } = makeService()
  const root = await mount(service)
  await until(() => input(root) !== undefined, 'the project field')
  const original = RegExp.prototype.test
  let projections = 0
  CORTANA_PROJECT_ID.test = function (value: string) {
    projections += 1
    return original.call(this, value)
  }
  try {
    projections = 0
    const field = input(root)
    const type = (value: string) => {
      field.value = value
      field.dispatchEvent(new Event('input', { bubbles: true }))
      flush()
    }
    type('my notes/work')
    expect(field.getAttribute('aria-invalid')).toBe('true')
    expect(button(root, 'Activate').disabled).toBe(true)
    for (const value of ['work', 'work-notes', 'work_notes', 'work.notes', 'work:notes']) {
      type(value)
      expect(field.getAttribute('aria-invalid')).toBeNull()
      expect(button(root, 'Activate').disabled).toBe(false)
    }
    // One test per distinct value, not once per reactive reader (aria-invalid and the button).
    expect(projections).toBe(6)
    expect(calls).toEqual([['state'], ['mapping']])
  } finally {
    delete (CORTANA_PROJECT_ID as { test?: unknown }).test
  }
})

test('an unchanged refresh keeps the card and field, then a changed state redraws it', async () => {
  let stateReads = 0
  let mappingReads = 0
  const state: {
    availability: State['availability']
    releaseKeyPublished: boolean
    version: string
  } = { availability: 'installed', releaseKeyPublished: true, version: '1.2.3' }
  const mapping = { projectId: null as string | null, suggestedProjectId: 'default' }
  let stateCalls = 0
  const service: Service = {
    state: async () => {
      stateCalls += 1
      return counted({ ...state }, () => (stateReads += 1)) as never
    },
    mapping: async () => counted({ ...mapping }, () => (mappingReads += 1)) as never,
    review: async () => ({
      tag: 'v1.2.3',
      version: '1.2.3',
      requestedPermissions: ['context-read'],
    }),
    install: async () => {},
    update: async () => {},
    reinstall: async () => ({ keptAt: '/tmp/kept' }),
    activate: async () => {},
    deactivate: async () => {},
    pickExportFolder: async () => null,
    uninstall: async () => ({ exportedTo: null }),
  }
  const root = await mount(service)
  await until(() => input(root) !== undefined, 'the project field')
  const fieldBefore = input(root)
  const captionBefore = root.querySelector('.workspace-app-library__tile-caption')
  stateReads = 0
  mappingReads = 0
  stateCalls = 0
  button(root, 'Check for update').click()
  await until(() => stateCalls >= 1, 'the refresh')
  await promisesSettled()
  flush()
  expect(input(root)).toBe(fieldBefore)
  expect(root.querySelector('.workspace-app-library__tile-caption')).toBe(captionBefore)
  expect(stateReads).toBeLessThanOrEqual(10)
  expect(mappingReads).toBeLessThanOrEqual(4)
  expect(root.textContent).toContain('Installed')

  // A changed state still refreshes the card even after the unchanged fast path.
  state.availability = 'corrupt'
  button(root, 'Check for update').click()
  await until(() => root.textContent?.includes('Damaged') === true, 'the changed state')
  await promisesSettled()
  flush()
  expect(root.textContent).toContain("Its files on this computer can't be read.")
  expect(root.querySelector('#cortana-add-on-project')).toBeNull()
  expect(button(root, 'Reinstall')).toBeDefined()
})
