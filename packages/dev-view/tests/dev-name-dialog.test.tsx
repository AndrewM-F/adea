// A refused rename is a toast, as a refused delete is, and the dialog stays open with the name as
// typed. The DOM is registered before the components load.
import { afterAll, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { toast } = await import('@adea-ai/ui/components/ui/toast')
const { DevNameDialog } = await import('../src/sidebar/dev-nav-dialogs')
const { until } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

test('a refused rename is a toast and keeps the dialog open', async () => {
  const errors = spyOn(toast, 'error')
  let closed = false
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <DevNameDialog
        title="Rename session"
        description="Names this session."
        label="Session name"
        initialValue="Cache work"
        confirmLabel="Rename"
        onSubmit={async () => 'The session moved on.'}
        onClose={() => (closed = true)}
      />
    ),
    host
  )
  try {
    await until(() => document.querySelector('form') !== null, 'the dialog')
    const form = document.querySelector('form')!
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await until(() => errors.mock.calls.length > 0, 'the toast')
    expect(errors.mock.calls.map(([title]) => title)).toEqual(['The session moved on.'])
    expect(closed).toBe(false)
    expect(form.isConnected).toBe(true)
    expect(form.textContent).not.toContain('The session moved on.')
    expect(form.querySelector('input')!.value).toBe('Cache work')
    expect(form.querySelector('input')!.getAttribute('aria-invalid')).toBe('true')
  } finally {
    dispose()
    host.remove()
    errors.mockRestore()
  }
})
