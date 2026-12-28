// Settings › Octy › Pi host: the chip and switch follow the host on this computer while it starts
// and when a read fails for a moment, and say why it is not running.
import { afterAll, afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { OctyHostSection, OctySpendCapRow } = await import('../../src/octy-settings')
const { piHostProblem } = await import('../../src/pi-host-status')
const { onSystem } = await import('./on-system')

let dispose: (() => void) | undefined
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  dispose?.()
  dispose = undefined
  jest.useRealTimers()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 40; index += 1) {
    jest.advanceTimersByTime(0)
    await Promise.resolve()
  }
}
const later = async (ms: number) => {
  jest.advanceTimersByTime(ms)
  await settle()
}

function mount(client: Record<string, unknown>, Row = OctyHostSection) {
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <Row client={client as never} workspaceId="wsp-1" />, host)
  return { host }
}
const chip = (host: HTMLElement) => host.querySelector('[data-pi-host-status]')?.textContent?.trim()
const toggle = (host: HTMLElement) => host.querySelector<HTMLInputElement>('input[role="switch"]')

const starting = async () => ({ status: 'host_starting', enabled: true })
const running = { status: 'running', enabled: true }
const refused = (status: number, code: string) => Object.assign(new Error(code), { status, code })

test('a read that fails for a moment is asked again, and never says the app is missing', async () => {
  let reads = 0
  const { host } = mount({
    piHostSwitch: async () => {
      reads += 1
      if (reads <= 2) throw refused(503, 'cloud_unreachable')
      return running
    },
  })
  await settle()
  expect(host.textContent).not.toContain('Needs ADEA Desktop')
  await later(5_000)
  await later(5_000)
  expect(chip(host)).toBe('Running')
  expect(toggle(host)!.disabled).toBe(false)
})

test('a browser and a member who cannot manage the workspace each read why', async () => {
  const browser = mount({ piHostSwitch: () => Promise.reject(refused(404, 'not_found')) })
  await settle()
  expect(browser.host.textContent).toContain('Needs ADEA Desktop on this computer.')
  expect(toggle(browser.host)).toBeNull()
  dispose!()
  const member = mount({ piHostSwitch: () => Promise.reject(refused(403, 'forbidden')) })
  await settle()
  expect(member.host.textContent).toContain('Only a workspace manager can change this.')
  expect(toggle(member.host)).toBeNull()
})

const locked = () => piHostProblem('credential_store_unavailable')
test('a host that cannot run says what to do about it', async () => {
  const { host } = mount({ piHostSwitch: async () => ({ status: 'no_bundle', enabled: true }) })
  await settle()
  expect(host.textContent).toContain('This build has no Pi host.')
  onSystem('MacIntel', () => expect(locked()).toStartWith('It can’t open the Keychain.'))
  onSystem('Win32', () => expect(locked()).toStartWith('ADEA can’t open your system keyring.'))
})

test('an answer asked for before the switch moved does not move it back', async () => {
  const late = Promise.withResolvers<unknown>()
  let reads = 0
  const { host } = mount({
    piHostSwitch: () => {
      reads += 1
      return reads < 3 ? Promise.resolve({ status: 'host_starting', enabled: true }) : late.promise
    },
    setPiHostEnabled: async (_: string, enabled: boolean) => ({ status: 'disabled', enabled }),
  })
  await settle()
  await later(1_500)
  await later(1_500)
  expect(reads).toBe(3)
  toggle(host)!.click()
  await settle()
  expect(chip(host)).toBe('Off')
  late.resolve(running)
  await settle()
  expect(chip(host)).toBe('Off')
  expect(toggle(host)!.checked).toBe(false)
})

test('a refused switch while the host starts still ends on what the host says', async () => {
  let answer: () => Promise<unknown> = starting
  const { host } = mount({
    piHostSwitch: () => answer(),
    setPiHostEnabled: () => Promise.reject(refused(503, 'pi_host_switch_failed')),
  })
  await settle()
  // A read is under way when the switch moves, and its answer no longer counts.
  answer = () => Promise.withResolvers<unknown>().promise
  await later(1_500)
  answer = async () => running
  toggle(host)!.click()
  await settle()
  await later(1_500)
  expect(chip(host)).toBe('Running')
})

test('the spend cap shows once the host answers, after a read that failed for a moment', async () => {
  let reads = 0
  const { host } = mount(
    {
      piHostSwitch: async () => {
        reads += 1
        if (reads === 1) throw refused(503, 'cloud_unreachable')
        return { ...running, spendCapUsd: '50' }
      },
    },
    OctySpendCapRow
  )
  await settle()
  expect(host.querySelector('select')).toBeNull()
  await later(5_000)
  expect(host.querySelector('select')?.value).toBe('50')
})
