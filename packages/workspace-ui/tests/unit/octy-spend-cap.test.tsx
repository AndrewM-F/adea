// Settings › Octy › Who pays, "Spend cap": a preset menu where this computer runs the Pi host, and
// nothing elsewhere; a refused change is a toast and the menu goes back to the cap in force.
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { recordedToasts, clearRecordedToasts } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { OctySpendCapRow } = await import('../../src/octy-settings')

let dispose: (() => void) | undefined
beforeEach(() => clearRecordedToasts())
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 12; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

function mount(client: Record<string, unknown>) {
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <OctySpendCapRow client={client as never} workspaceId="wsp-1" />, host)
  return host
}

const select = (host: HTMLElement) =>
  host.querySelector<HTMLSelectElement>('select[aria-label="Spend cap"]')

test('offers the presets with the cap in force, and a pick goes to this computer’s host', async () => {
  const sets: Array<[string, string]> = []
  const host = mount({
    piHostSwitch: async () => ({ status: 'running', enabled: true, spendCapUsd: '50' }),
    setPiHostSpendCap: async (workspaceId: string, capUsd: string) => {
      sets.push([workspaceId, capUsd])
      return { status: 'host_starting', enabled: true, spendCapUsd: capUsd }
    },
  })
  await settle()
  const menu = select(host)!
  expect([...menu.options].map((option) => option.textContent)).toEqual([
    'No cap',
    '$25',
    '$50',
    '$100',
    '$250',
    '$500',
  ])
  expect(menu.value).toBe('50')
  menu.value = '250'
  menu.dispatchEvent(new Event('change', { bubbles: true }))
  await settle()
  expect(sets).toEqual([['wsp-1', '250']])
  expect(select(host)!.value).toBe('250')
  expect(recordedToasts).toEqual([])
})

test('no cap is a choice like the others, and shows as one', async () => {
  const sets: string[] = []
  const host = mount({
    piHostSwitch: async () => ({ status: 'running', enabled: true, spendCapUsd: 'none' }),
    setPiHostSpendCap: async (_workspaceId: string, capUsd: string) => {
      sets.push(capUsd)
      return { status: 'host_starting', enabled: true, spendCapUsd: capUsd }
    },
  })
  await settle()
  const menu = select(host)!
  expect(menu.selectedOptions[0]!.textContent).toBe('No cap')
  for (const pick of ['100', 'none']) {
    menu.value = pick
    menu.dispatchEvent(new Event('change', { bubbles: true }))
    await settle()
  }
  expect(sets).toEqual(['100', 'none'])
  expect(recordedToasts).toEqual([])
})

test('a refused change is a toast, and the menu keeps the cap in force', async () => {
  const host = mount({
    piHostSwitch: async () => ({ status: 'running', enabled: true, spendCapUsd: '100' }),
    setPiHostSpendCap: async () => {
      throw new Error('nope')
    },
  })
  await settle()
  const menu = select(host)!
  menu.value = '500'
  menu.dispatchEvent(new Event('change', { bubbles: true }))
  await settle()
  expect(select(host)!.value).toBe('100')
  expect(recordedToasts).toEqual([
    { tone: 'error', title: 'Couldn’t change the spend cap. Try again.' },
  ])
})

test('nothing shows where this computer runs no host', async () => {
  const host = mount({
    piHostSwitch: async () => {
      throw new Error('pi_device_unavailable')
    },
  })
  await settle()
  expect(select(host)).toBeNull()
  expect(host.textContent).toBe('')
})
