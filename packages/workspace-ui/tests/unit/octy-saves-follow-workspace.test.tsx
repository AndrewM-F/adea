// Settings › Octy: "Runs on" says when Adea could not be read, instead of naming a machine nobody
// chose, and a save that answers late belongs to the workspace it was made in.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { recordedTitles, clearRecordedToasts } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { OctyRunsOnSection, OctySpendCapRow } = await import('../../src/octy-settings')
const { chosenMachine } = await import('../../src/machine-selection')
const { promisesSettled, until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const NODES = {
  nodes: ['Desk', 'Studio'].map((displayName) => ({
    pairingState: 'paired',
    controlPlaneRuntimeNodeRefId: `rnr_${'0'.repeat(25)}${displayName === 'Desk' ? '1' : '2'}`,
    displayName,
  })),
}
const DESK = NODES.nodes[0]!.controlPlaneRuntimeNodeRefId

function mount(client: Record<string, unknown>, Row: typeof OctySpendCapRow) {
  const [workspaceId, setWorkspaceId] = createSignal('wsp-a')
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <Row client={client as never} workspaceId={workspaceId()} />, host)
  return { host, setWorkspaceId }
}
const trigger = (host: HTMLElement) =>
  host.querySelector<HTMLButtonElement>('button[aria-label^="Octy machine"]')!
const press = (element: Element) => {
  for (const type of ['pointerdown', 'pointerup'])
    element.dispatchEvent(
      new PointerEvent(type, { bubbles: true, pointerType: 'mouse', button: 0 })
    )
  ;(element as HTMLElement).click()
}
const pick = async (host: HTMLElement, label: string) => {
  press(trigger(host))
  const option = () =>
    [...document.querySelectorAll('[role="option"]')].find((item) =>
      item.textContent?.startsWith(label)
    )
  await until(() => Boolean(option()), `the ${label} option`)
  press(option()!)
}

test('a choice that could not be read is not shown as the default machine', async () => {
  const { host } = mount(
    {
      relayJson: () => Promise.reject(new Error('offline')),
      listRuntimeNodes: async () => ({ nodes: [NODES.nodes[0]] }),
    },
    OctyRunsOnSection
  )
  await until(() => !trigger(host).disabled, 'the menu')
  expect(trigger(host).textContent).toBe('Couldn’t load')
})

test('machines that could not be read are not called removed', async () => {
  const { host } = mount(
    {
      relayJson: async () => ({ host: DESK, updatedAt: null }),
      listRuntimeNodes: () => Promise.reject(new Error('offline')),
    },
    OctyRunsOnSection
  )
  await until(() => !trigger(host).disabled, 'the menu')
  expect(trigger(host).textContent).toBe('Couldn’t load')
})

test('a pick Adea refused, and Add machine, never read as the chosen machine', async () => {
  const { host } = mount(
    {
      relayJson: (_path: string, init: RequestInit) =>
        init.method === 'PUT'
          ? Promise.reject(new Error('offline'))
          : Promise.resolve({ host: null, updatedAt: null }),
      listRuntimeNodes: async () => NODES,
    },
    OctyRunsOnSection
  )
  await until(() => !trigger(host).disabled, 'the menu')
  await pick(host, 'Desk')
  await until(() => recordedTitles().length === 1, 'the toast')
  expect(recordedTitles()).toEqual(['Couldn’t change it. Try again.'])
  expect(trigger(host).textContent).toBe('Choose a machine')
  await pick(host, 'Add machine')
  await promisesSettled()
  expect(trigger(host).textContent).toBe('Choose a machine')
})

test('a machine picked for one workspace never becomes the next one’s', async () => {
  const saved = Promise.withResolvers<unknown>()
  const puts: string[] = []
  const { host, setWorkspaceId } = mount(
    {
      relayJson: (path: string, init: RequestInit) => {
        if (init.method !== 'PUT') return Promise.resolve({ host: null, updatedAt: null })
        puts.push(path)
        return saved.promise
      },
      listRuntimeNodes: async () => NODES,
    },
    OctyRunsOnSection
  )
  await until(() => !trigger(host).disabled, 'the menu')
  await pick(host, 'Desk')
  await until(() => puts.length === 1, 'the save')
  setWorkspaceId('wsp-b')
  saved.resolve({ host: DESK, updatedAt: null })
  await until(() => chosenMachine('wsp-a') === DESK, 'the choice in its workspace')
  expect(chosenMachine('wsp-b')).toBeNull()
  await until(() => !trigger(host).disabled, 'the menu')
  expect(trigger(host).textContent).toBe('Choose a machine')
  expect(recordedTitles()).toEqual([])
})

test('a spend cap saved for one workspace is not shown for the next', async () => {
  const saved = Promise.withResolvers<unknown>()
  const { host, setWorkspaceId } = mount(
    {
      piHostSwitch: async (workspaceId: string) => ({
        status: 'running',
        enabled: true,
        spendCapUsd: workspaceId === 'wsp-a' ? '50' : '25',
      }),
      setPiHostSpendCap: () => saved.promise,
    },
    OctySpendCapRow
  )
  const menu = () => host.querySelector<HTMLSelectElement>('select')
  await until(() => menu()?.value === '50', 'the cap')
  menu()!.value = '500'
  menu()!.dispatchEvent(new Event('change', { bubbles: true }))
  setWorkspaceId('wsp-b')
  await until(() => menu()?.value === '25', 'the other workspace’s cap')
  saved.resolve({ status: 'running', enabled: true, spendCapUsd: '500' })
  await until(() => !menu()!.disabled, 'the save')
  expect(menu()!.value).toBe('25')
})
