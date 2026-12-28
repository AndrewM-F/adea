// Settings › Machines › Pi Roam: how it is doing, and what helps when it did not start.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RoamHostAction, RoamHostStatus } from '@adea-ai/types/roam'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { RoamHostSection } = await import('../../src/roam/host-settings')

let dispose = () => {}
afterEach(() => {
  dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  await Bun.sleep(0)
  flush()
}
const button = (name: string) =>
  [...document.querySelectorAll('button')].find((one) => one.textContent?.trim() === name)

async function show(first: RoamHostStatus | 'none') {
  let status = first
  const log: string[] = []
  dispose = render(
    () => (
      <RoamHostSection
        host={async (action: RoamHostAction) => {
          if (action !== 'status') log.push(action)
          if (status === 'none') throw Object.assign(new Error('off'), { code: 'off' })
          return status
        }}
      />
    ),
    document.body
  )
  await settle()
  return {
    log,
    settle,
    button,
    answer: (next: RoamHostStatus) => (status = next),
    text: () => document.body.textContent ?? '',
    state: () => document.querySelector('[data-roam-status]')?.getAttribute('data-roam-status'),
  }
}

test('before it is needed it says what is downloaded, and downloads it when asked', async () => {
  const page = await show({ on: false, waiting: true, state: 'off' })
  expect(page.text()).toContain('about 120 MB, which takes about 520 MB on disk')
  // To look at it starts nothing.
  expect(page.log).toEqual([])
  page.answer({
    on: true,
    state: 'installing',
    phase: 'downloading',
    receivedBytes: 20_000_000,
    totalBytes: 110_000_000,
  })
  page.button('Download')!.click()
  await page.settle()
  await page.settle()
  expect(page.log).toEqual(['begin'])
  expect(page.state()).toBe('installing')
  expect(page.text()).toContain('20 of 110 MB')
  expect(page.button('Download')).toBeUndefined()
})

test('unpacking and a slow first start say that they can take minutes, not that they failed', async () => {
  const bytes = { receivedBytes: 44_000_000, totalBytes: 110_000_000 }
  const unpacking = await show({ on: true, state: 'installing', phase: 'unpacking', ...bytes })
  expect(unpacking.text()).toContain('Unpacking: 40%. This can take a few minutes')
  dispose()
  const starting = await show({ on: true, state: 'starting' })
  expect(starting.text()).toContain('The first start can take a few minutes')
  expect(starting.button('Try again')).toBeUndefined()
})

test('a failed start says what helps and offers both ways out', async () => {
  const page = await show({ on: true, state: 'failed', code: 'offline' })
  expect(page.text()).toContain('Connect to the internet')
  page.button('Try again')!.click()
  await page.settle()
  page.button('Reinstall')!.click()
  await page.settle()
  expect(page.log).toEqual(['retry', 'reinstall'])
})

test('a workspace whose place is gone says how to get it back, and offers no reinstall', async () => {
  const page = await show({ on: true, state: 'failed', code: 'place_gone' })
  expect(page.text()).toContain('Restore it there, then try again')
  expect(page.button('Reinstall')).toBeUndefined()
  page.button('Try again')!.click()
  await page.settle()
  expect(page.log).toEqual(['retry'])
})

test('a system without Roam offers no retry', async () => {
  const page = await show({ on: true, state: 'failed', code: 'unsupported' })
  expect(page.text()).toContain('isn’t available for this computer')
  expect(page.button('Try again')).toBeUndefined()
})

test('a computer that runs no agents says so', async () => {
  const page = await show('none')
  expect(page.text()).toContain('runs no agents')
  expect(page.state()).toBeUndefined()
})
