import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { RootStatePage } = await import('../src/start/root-state-page')

let dispose: (() => void) | undefined

afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.replaceChildren()
})
afterAll(() => GlobalRegistrator.unregister())

function show(focusOnShow = false, onReconnect?: () => void) {
  const host = document.body.appendChild(document.createElement('div'))
  dispose = render(
    () => (
      <RootStatePage
        focusOnShow={focusOnShow}
        onReconnect={onReconnect}
        eyebrow="ADEA"
        title="Unable to open ADEA"
        detail="Reload to try again."
        actionLabel="Try again"
      />
    ),
    host
  )
  flush()
  const panel = host.querySelector('main > section')!
  return { panel, heading: panel.querySelector('h1')!, link: panel.querySelector('a')! }
}

test('an error gives focus to its heading and keeps the recovery link', () => {
  const { panel, heading, link } = show(true)
  expect(document.activeElement).toBe(heading)
  expect(heading.getAttribute('tabindex')).toBe('-1')
  expect(panel.getAttribute('aria-labelledby')).toBe(heading.id)
  expect(heading.tagName).toBe('H1')
  expect(heading.textContent).toBe('Unable to open ADEA')
  expect(document.getElementById(heading.getAttribute('aria-describedby')!)?.textContent).toBe(
    'Reload to try again.'
  )
  expect(panel.querySelector('.auth-eyebrow')?.textContent).toBe('ADEA')
  expect(link.textContent).toBe('Try again')
  expect(link.getAttribute('href')).toBe('/')
})

test('an ordinary fallback does not move focus or add a stop to the tab order', () => {
  const initial = document.body.appendChild(document.createElement('button'))
  initial.focus()
  const { heading } = show()
  expect(document.activeElement).toBe(initial)
  expect(heading.hasAttribute('tabindex')).toBe(false)
})

test('a page the lost connection caused opens again once the browser is back online', () => {
  let reopened = 0
  show(true, () => (reopened += 1))
  expect(reopened).toBe(0)
  window.dispatchEvent(new Event('online'))
  window.dispatchEvent(new Event('online'))
  expect(reopened).toBe(1)

  dispose?.()
  show(true, () => (reopened += 1))
  dispose?.()
  dispose = undefined
  window.dispatchEvent(new Event('online'))
  expect(reopened).toBe(1)
})
