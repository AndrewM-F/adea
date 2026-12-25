// The Files pane of a folder on another machine, from the keyboard: each folder's rows replace the
// ones before, and the place moves with them.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { LocationFilesPane } = await import('../src/locations/folder-panel')
const { until } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

const folders: Record<string, readonly { name: string; kind: string }[]> = {
  '': [
    { name: 'docs', kind: 'directory' },
    { name: 'src', kind: 'directory' },
  ],
  src: [{ name: 'main.ts', kind: 'file' }],
}

test('opening a folder, going up and closing a file keep the place', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <LocationFilesPane
        runtime={
          {
            execute: async ({
              operation,
              body,
            }: {
              operation: string
              body: { path?: string }
            }) => ({
              ok: true,
              value:
                operation === 'dev.machine.fileList'
                  ? { items: folders[body.path ?? ''] }
                  : { text: 'one line', lines: 1 },
            }),
          } as never
        }
        scope={{} as never}
        rootId="root"
        label="Rack"
      />
    ),
    host
  )
  const button = (name: string) => () =>
    [...host.querySelectorAll('button')].find((item) => item.textContent === name)
  const press = async (find: () => HTMLElement | null | undefined, what: string) => {
    await until(() => Boolean(find()), what)
    find()!.focus()
    find()!.click()
  }
  await press(button('src/'), 'the src folder')
  await until(() => document.activeElement === button('main.ts')(), 'the first row to have focus')
  await press(button('main.ts'), 'the file')
  await press(button('Close'), 'the open file')
  await until(() => document.activeElement === button('main.ts')(), 'the file row to have focus')
  await press(button('Up'), 'Up')
  await until(
    () => document.activeElement === button('src/')(),
    'the folder just left to have focus'
  )
  dispose()
  host.remove()
  expect(document.activeElement).toBe(document.body)
})
