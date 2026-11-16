// The archive shelf confirms a delete in an alert dialog whose open state is the shelf's pending
// delete. Escape is the dialog's Cancel, but the shelf ignored a close it did not start, so the
// pending delete stayed and the dialog could not be dismissed from the keyboard. The DOM is
// registered before the components load because Solid's browser build decides what it is when
// imported.
import { afterAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('solid-js/web')
const { createSignal } = await import('solid-js')
const { ArchiveShelf } = await import('../src/sidebar/archive-shelf')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 5))

describe('Archive shelf', () => {
  test('Escape cancels a pending delete', async () => {
    const [pending, setPending] = createSignal<string | undefined>()
    let cancels = 0
    const container = document.createElement('div')
    document.body.appendChild(container)
    const dispose = render(
      () => (
        <ArchiveShelf
          state={{
            status: 'ready',
            items: [
              { id: 'session-1', projectId: 'p', title: 'Old session', archivedAt: 'legacy' },
            ],
            ...(pending() ? { pendingDeleteId: pending() } : {}),
          }}
          onRestore={() => undefined}
          onRequestDelete={(id) => setPending(id)}
          onCancelDelete={() => {
            cancels += 1
            setPending(undefined)
          }}
          onConfirmDelete={() => setPending(undefined)}
        />
      ),
      container
    )
    ;(container.querySelector('button') as HTMLElement).click()
    await settle()
    const trigger = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Delete…'
    )
    trigger?.click()
    for (let tick = 0; tick < 3; tick += 1) await settle()
    expect(pending()).toBe('session-1')
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull()
    const dialog = document.querySelector('[role="alertdialog"]') as HTMLElement
    dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    for (let tick = 0; tick < 3; tick += 1) await settle()
    expect(cancels).toBe(1)
    expect(pending()).toBeUndefined()
    dispose()
  })
})
