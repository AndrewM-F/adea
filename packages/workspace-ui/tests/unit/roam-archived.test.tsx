import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { RoamArchivedDialog } = await import('../../src/roam/session-row-menu')
const { fakeRoam } = await import('./roam-visual-fake')
const { until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const button = (name: string) =>
  [...document.querySelectorAll('button')].find((one) => one.getAttribute('aria-label') === name)

test('restoring an archived conversation leaves the keyboard on the next one', async () => {
  const fake = fakeRoam({
    'sessions.archived': () => ({
      sessions: [
        { id: 'a', name: 'Alpha', archivedAt: 2 },
        { id: 'b', name: 'Beta', archivedAt: 1 },
      ],
    }),
  })
  dispose = render(
    () => <RoamArchivedDialog roam={fake.roam as never} onClose={() => {}} />,
    document.body
  )
  await until(() => !!button('Restore Alpha'), 'the list')
  button('Restore Alpha')!.focus()
  button('Restore Alpha')!.click()
  await until(() => !button('Restore Alpha') && !button('Restore Beta')!.disabled, 'the restore')
  await until(() => document.activeElement === button('Restore Beta'), 'the focus')
  button('Restore Beta')!.click()
  await until(() => !button('Restore Beta'), 'the second restore')
  expect(document.activeElement?.textContent).toBe('Nothing is archived.')
})
