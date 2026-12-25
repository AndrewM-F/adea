// The screens before a workspace opens: a retry and a refused create take the control in use away,
// so focus goes to what the screen then says, or back to the control.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'https://adea.test/' })

// What the build defines for the web app.
Object.assign(globalThis, { __ADEA_DESKTOP_COMPONENTS__: false })

const { createSignal, flush } = await import('solid-js')
const { render } = await import('@solidjs/web')
const { DesktopStartSurface } = await import('../src/components/desktop-workspace-entry')
const { WorkspaceEmpty } = await import('../src/components/workspace-empty')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.replaceChildren()
})
afterAll(() => GlobalRegistrator.unregister())

const button = (name: string) =>
  [...document.querySelectorAll('button')].find((each) => each.textContent?.trim() === name)!

test('a retry that fails gives focus to the message that says why', () => {
  const [busy, setBusy] = createSignal(false)
  dispose = render(
    () => (
      <DesktopStartSurface
        busy={busy()}
        message="Couldn’t reach ADEA."
        status="failed"
        onRetry={() => setBusy(true)}
      />
    ),
    document.body.appendChild(document.createElement('div'))
  )
  flush()
  button('Try again').focus()
  button('Try again').click()
  flush()
  expect(button('Try again')).toBeUndefined()
  setBusy(false)
  flush()
  expect(document.activeElement?.textContent).toBe('Couldn’t reach ADEA.')
})

test('a workspace that could not be created gives focus back to its field', async () => {
  dispose = render(
    () => <WorkspaceEmpty onCreate={() => Promise.reject(new Error('refused'))} />,
    document.body.appendChild(document.createElement('div'))
  )
  flush()
  const field = document.querySelector('input')!
  field.value = 'Acme'
  field.dispatchEvent(new Event('input', { bubbles: true }))
  flush()
  field.focus()
  button('Create workspace').click()
  // The browser drops focus from a control as it is disabled; happy-dom leaves it.
  field.blur()
  await new Promise((resolve) => setTimeout(resolve, 0))
  flush()
  expect(document.activeElement).toBe(field)
})
