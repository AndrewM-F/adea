// Settings › Octy › Pi host: the chip and switch follow the host on this computer while it starts,
// when a read fails for a moment, and when it is started elsewhere on the page.
import { afterAll, afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { controlPlaneQueryKeys } = await import('@adea-ai/data/control-plane')
const { OctyHostSection, OctySpendCapRow } = await import('../../src/octy-settings')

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
  const full = { listProviderKeys: async () => ({ canManage: true, connections: [] }), ...client }
  const queryClient = new QueryClient()
  dispose = render(
    () => (
      <QueryClientProvider client={queryClient}>
        <Row client={full as never} workspaceId="wsp-1" />
      </QueryClientProvider>
    ),
    host
  )
  return { host, queryClient }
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

test('a host started elsewhere on the page shows as running here', async () => {
  let status = 'host_not_ready'
  const { host, queryClient } = mount({ piHostSwitch: async () => ({ status, enabled: true }) })
  await settle()
  expect(chip(host)).toBe('Not running')
  // Start Pi host under Agent models: the host serves, and the keys are read again.
  status = 'running'
  await later(10)
  void queryClient.refetchQueries({ queryKey: controlPlaneQueryKeys.providerKeys('wsp-1') })
  await settle()
  expect(chip(host)).toBe('Running')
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
