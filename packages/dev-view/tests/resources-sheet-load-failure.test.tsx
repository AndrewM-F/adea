// The sheet's content is its own chunk. When that does not load, the sheet closes for its opener:
// it stayed open with nothing in it, so the next press of the button only closed it.
import { afterAll, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

void mock.module('../src/resources/resources-pane', () => {
  throw new TypeError('Failed to fetch dynamically imported module')
})
const { render } = await import('@solidjs/web')
const { ResourcesSheet } = await import('../src/resources/resources-sheet')

afterAll(() => GlobalRegistrator.unregister())

test('resources that do not load close the sheet', async () => {
  const warn = console.warn
  console.warn = () => undefined
  let closed = 0
  const dispose = render(() => <ResourcesSheet onClose={() => (closed += 1)} />, document.body)
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(closed).toBe(1)
  dispose()
  console.warn = warn
})
