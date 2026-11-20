// The hosted sim re-checks its configuration when the browser comes back online and on Try again.
// Each re-check read the resource directly, which suspended the boundary around the sim and swapped
// the whole surface for its fallback and back. The DOM is registered before Solid loads because its
// browser build decides what it is when it is imported.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { Loading } = await import('solid-js')
const { HostedSimEntry } = await import('../src/components/hosted-sim-entry')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 6; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

async function mount(configurations: Array<Record<string, unknown>>) {
  let reads = 0
  const client = {
    simConfiguration: async () => {
      const next = configurations[Math.min(reads, configurations.length - 1)]!
      reads += 1
      await new Promise((resolve) => setTimeout(resolve, 0))
      return next
    },
    // The launch grant never arrives: the frame stays in its connecting state.
    requestSimLaunch: () => new Promise(() => {}),
  }
  const counter = { fallbacks: 0 }
  const Fallback = () => {
    counter.fallbacks += 1
    return <p>Loading</p>
  }
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(
    () => (
      <Loading fallback={<Fallback />}>
        <div data-surface="">
          <HostedSimEntry client={client as never} />
        </div>
      </Loading>
    ),
    host
  )
  await settle()
  const surface = host.querySelector<HTMLElement>('[data-surface]')!
  surface.scrollTop = 80
  // Whatever the first render showed, a re-check must not show the fallback again.
  const mounted = counter.fallbacks
  return {
    counter,
    fallbacksSinceMount: () => counter.fallbacks - mounted,
    reads: () => reads,
    host,
    kept: () =>
      host.querySelector('[data-surface]') === surface &&
      surface.isConnected &&
      surface.scrollTop === 80,
  }
}

test('coming back online re-checks the configuration without suspending', async () => {
  const sim = await mount([{ frameOrigin: 'https://sim.example.com' }])
  expect(sim.counter.fallbacks).toBeLessThanOrEqual(1)
  window.dispatchEvent(new Event('offline'))
  await settle()
  window.dispatchEvent(new Event('online'))
  await settle()
  expect(sim.reads()).toBe(2)
  expect(sim.fallbacksSinceMount()).toBe(0)
  expect(sim.kept()).toBe(true)
  expect(sim.host.querySelector('[data-agent-sim-hosted]')).not.toBeNull()
})

test('Try again after a failed configuration read never suspends', async () => {
  const sim = await mount([
    { frameOrigin: null, allowLoopbackHttp: false, failed: true },
    { frameOrigin: 'https://sim.example.com' },
  ])
  const retry = [...sim.host.querySelectorAll('button')].find(
    (button) => button.textContent === 'Try again'
  )
  expect(retry).toBeDefined()
  retry!.click()
  await settle()
  expect(sim.reads()).toBe(2)
  expect(sim.fallbacksSinceMount()).toBe(0)
  expect(sim.kept()).toBe(true)
  // The sim itself is mounted now, past the configuration notice.
  expect(sim.host.querySelector('[data-agent-sim-hosted]')).not.toBeNull()
})
