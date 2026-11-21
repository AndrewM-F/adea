/**
 * Creating a Task closes its panel once the server has accepted it. The close is asked for in the
 * same tick that ends the "Creating…" state, so it must not be refused by the saving guard that
 * keeps a dismissal from interrupting the write.
 */
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { TaskPanel } = await import('../../src/task-detail')

const mounted: (() => void)[] = []
afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')

test('a created Task closes its panel', async () => {
  const created: string[] = []
  const root = document.createElement('div')
  document.body.append(root)
  mounted.push(
    render(
      () => (
        <TaskPanel
          mode="create"
          agents={[]}
          busy={false}
          projects={[]}
          tasks={[]}
          onClose={() => undefined}
          onCreate={async (input) => {
            created.push(input.title)
          }}
        />
      ),
      root
    )
  )
  flush()
  await settle()
  expect(dialog()).not.toBeNull()
  const title = dialog()!.querySelector<HTMLInputElement>('input[name="title"], input')!
  title.value = 'Write release notes'
  title.dispatchEvent(new Event('input', { bubbles: true }))
  flush()
  const create = [...dialog()!.querySelectorAll('button')].find(
    (button) => button.textContent?.trim() === 'Create task'
  )!
  expect(create.disabled).toBe(false)
  create.click()
  for (let i = 0; i < 5; i++) {
    flush()
    await settle()
  }
  expect(created).toEqual(['Write release notes'])
  const open = dialog()
  expect(open === null || open.hasAttribute('data-closed') || !open.isConnected).toBe(true)
})
