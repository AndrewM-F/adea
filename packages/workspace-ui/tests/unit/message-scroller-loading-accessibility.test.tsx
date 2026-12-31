import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { MessageScroller } = await import('../../../ui/src/components/message-scroller')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

test('the history control remains a named button and loading is one readable status', async () => {
  const root = document.createElement('div')
  document.body.append(root)
  let loads = 0
  let finish: (() => void) | undefined
  const dispose = render(
    () => (
      <MessageScroller
        hasOlder
        olderLabel="Earlier history"
        loadingOlderLabel="Loading older records"
        onLoadOlder={() => {
          loads += 1
          return new Promise<void>((resolve) => (finish = resolve))
        }}
      >
        <p data-anchor-id="first">First message</p>
      </MessageScroller>
    ),
    root
  )
  try {
    const control = root.querySelector('[data-slot="message-scroller-older"]')!
    const button = control.querySelector('button')!
    expect(button.type).toBe('button')
    expect(button.disabled).toBe(false)
    expect(button.textContent?.trim()).toBe('Earlier history')
    expect(button.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true')
    button.click()
    button.click()
    flush()
    expect(loads).toBe(1)
    expect(control.querySelector('button')).toBeNull()
    const statuses = control.querySelectorAll('[role="status"]')
    expect(statuses).toHaveLength(1)
    expect(statuses[0]?.textContent?.trim()).toBe('Loading older records')
    const spinner = control.querySelector('[data-slot="spinner"]')!
    expect(spinner.getAttribute('aria-hidden')).toBe('true')
    expect(spinner.closest('.motion-reduce\\:hidden')).not.toBeNull()
  } finally {
    finish?.()
    dispose()
    root.remove()
  }
})
