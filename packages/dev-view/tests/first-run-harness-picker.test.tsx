// With no harness on the device the first-run picker opens by itself, once. It waits while the
// GitButler offer is on screen, so the two modals never stack and neither covers the other. The DOM
// is registered before the components load because Solid's browser build decides what it is when
// it is imported.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { delegateEvents, render } = await import('@solidjs/web')
delegateEvents(['click'])
const { FirstRunOnboarding } = await import('../src/chat/onboarding/first-run-onboarding')
const { gitButlerOfferOpen, holdGitButlerOfferOpen } = await import('../src/gitbutler/offer-open')
// Solid 2 applies writes in a batch; the hold and its release are read once applied.
const { flush: applyWrites } = await import('solid-js')

afterAll(() => GlobalRegistrator.unregister())

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
const pickerOpen = () =>
  [...document.querySelectorAll('[role="dialog"]')].some(
    // A closed dialog may stay in the DOM for its exit animation, marked data-closed.
    (dialog) =>
      !dialog.hasAttribute('data-closed') &&
      (dialog.textContent?.includes('It installs the usual way') ?? false)
  )

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})

function mount() {
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(
    () => (
      <FirstRunOnboarding
        facts={{
          identity: 'guest',
          harness: { state: 'none' },
          modelAccess: 'byok',
          projectReady: true,
          agentProfileReady: true,
        }}
        port={{
          installHarness: async () => {
            throw new Error('not in this test')
          },
          harnessInstallStatus: async () => {
            throw new Error('not in this test')
          },
          createConversation: async () => {
            throw new Error('not in this test')
          },
        }}
        onAction={() => undefined}
        onConversation={() => undefined}
      />
    ),
    host
  )
}

describe('first-run harness picker', () => {
  test('opens by itself when the device has no harness', async () => {
    mount()
    await flush()
    expect(pickerOpen()).toBe(true)
  })

  test('waits while the GitButler offer is open, then opens once it closes', async () => {
    const release = holdGitButlerOfferOpen()
    applyWrites()
    expect(gitButlerOfferOpen()).toBe(true)
    mount()
    await flush()
    expect(pickerOpen()).toBe(false)
    release()
    applyWrites()
    await flush()
    expect(gitButlerOfferOpen()).toBe(false)
    expect(pickerOpen()).toBe(true)
  })

  test('opens by itself only once: a later offer does not bring it back', async () => {
    mount()
    await flush()
    expect(pickerOpen()).toBe(true)
    const notNow = [...document.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === 'Not now'
    )
    expect(notNow).toBeDefined()
    notNow!.click()
    await flush()
    expect(pickerOpen()).toBe(false)
    const release = holdGitButlerOfferOpen()
    release()
    release()
    applyWrites()
    await flush()
    expect(gitButlerOfferOpen()).toBe(false)
    expect(pickerOpen()).toBe(false)
  })

  test('a first-run picker and a subsequently acquired GitButler offer hold do not overlap', async () => {
    let completeStatus!: () => void
    const status = new Promise<void>((resolve) => {
      completeStatus = resolve
    })
    let release: (() => void) | undefined
    const showOffer = status.then(() => {
      release = holdGitButlerOfferOpen()
    })
    mount()
    try {
      applyWrites()
      expect(pickerOpen()).toBe(true)
      completeStatus()
      await showOffer
      applyWrites()
      expect(gitButlerOfferOpen()).toBe(true)
      expect(pickerOpen()).toBe(false)
      release?.()
      applyWrites()
      expect(pickerOpen()).toBe(true)
    } finally {
      release?.()
      applyWrites()
    }
  })
})
