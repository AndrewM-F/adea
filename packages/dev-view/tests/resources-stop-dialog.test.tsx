// Stopping a process that then keeps running must not read as a success. The DOM is registered
// before the components load because Solid's browser build decides what it is when imported.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { StopDialog } = await import('../src/resources/resources-stop-dialog')
const { until } = await import('./until')
type StopIntent = import('../src/resources/resources-stop-dialog').StopIntent
type Run = import('../src/resources/resources-stop-dialog').ResourceCommandRunner

afterAll(() => GlobalRegistrator.unregister())

const intent = {
  mode: 'stop',
  row: {
    kind: 'foreign',
    title: 'vite',
    ports: [],
    record: {
      id: 'p1',
      label: 'vite',
      pid: 42,
      childCount: 0,
      startIdentity: 'boot:1',
      observationGeneration: 1,
    },
  },
} as unknown as StopIntent

const confirm = () =>
  [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find(
    (button) => (button.textContent?.trim() ?? '').startsWith('Stop') && !button.disabled
  )

const stopWith = async (outcome: string) => {
  const done: [string, boolean][] = []
  const run = (async (operation: string) =>
    operation.endsWith('Plan')
      ? {
          id: 'plan',
          digest: 'd',
          resource: { kind: 'foreign_process', id: 'p1', generation: 1 },
          steps: [],
          blockers: [],
          warnings: [],
        }
      : { outcome }) as unknown as Run
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <StopDialog
        intent={intent}
        run={run}
        onClose={() => undefined}
        onDone={(message, stopped) => done.push([message, stopped])}
      />
    ),
    host
  )
  await until(() => confirm() !== undefined, 'the planned stop')
  confirm()!.click()
  await until(() => done.length > 0, 'the outcome')
  dispose()
  host.remove()
  return done[0]!
}

test('a process that is still running is told apart from one that stopped', async () => {
  expect(await stopWith('stopped')).toEqual(['vite: Stopped.', true])
  expect(await stopWith('still_running')).toEqual([
    'vite: It is still running. Try again with force stop.',
    false,
  ])
})
