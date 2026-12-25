// "Choose a machine…" was the last row of the + menu, below every folder of the project. The menu's
// height is capped, so a project with many folders pushed it out of sight.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { NewSessionMenu } = await import('../src/sidebar/new-session-menu')
const { until } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

const rows = () => [...document.querySelectorAll<HTMLElement>('[role^="menuitem"]')]

test('Choose a machine comes before the folders', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  let chosen = 0
  const dispose = render(
    () => (
      <NewSessionMenu
        modes={{
          modes: [{ mode: 'local', state: 'ready' }],
          defaultMode: 'local',
          onStart: () => undefined,
          onPlacement: () => {
            chosen += 1
          },
        }}
        folders={[
          { id: 'one', label: 'Folder one' },
          { id: 'two', label: 'Folder two' },
        ]}
        onPickFolder={() => undefined}
      />
    ),
    host
  )
  flush()
  const trigger = host.querySelector<HTMLElement>('[data-dev-new-session-menu]')!
  trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
  trigger.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0 }))
  trigger.click()
  const at = (text: string) => rows().findIndex((row) => row.textContent?.includes(text))
  await until(() => at('Folder one') >= 0, 'the folders')
  expect(at('Choose a machine…')).toBeGreaterThanOrEqual(0)
  expect(at('Choose a machine…')).toBeLessThan(at('Folder one'))
  rows()[at('Choose a machine…')]!.click()
  await until(() => chosen === 1, 'the machine dialog')
  dispose()
  host.remove()
})
