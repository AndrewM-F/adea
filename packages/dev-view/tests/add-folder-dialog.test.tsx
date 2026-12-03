// Add folder (adea#316): a project gains a folder on this computer or on another machine. The DOM
// is registered before Solid loads because its browser build decides what it is when imported.
import { afterAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { AddFolderDialog } = await import('../src/sidebar/add-folder-dialog')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

function mount(view: () => unknown) {
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(view as () => never, container)
  return () => {
    dispose()
    container.remove()
  }
}

const buttonNamed = (name: string) =>
  [...document.querySelectorAll('button')].find((button) => button.textContent?.trim() === name)

const machines = [
  {
    machine: 'omarchy',
    title: 'Omarchy',
    connected: true,
    roots: [{ id: 'root-1', label: 'app', path: '/home/me/app' }],
  },
]

describe('AddFolderDialog', () => {
  test('this computer opens the folder picker', async () => {
    const calls: string[] = []
    let closed = false
    const dispose = mount(() => (
      <AddFolderDialog
        projectName="App"
        machines={machines}
        addLocal={async () => {
          calls.push('local')
          return undefined
        }}
        addRoot={async () => undefined}
        addRemotePath={async () => undefined}
        onClose={() => {
          closed = true
        }}
      />
    ))
    await settle()
    expect(document.body.textContent).toContain('Add folder to App')
    buttonNamed('Choose folder…')!.click()
    await settle()
    expect(calls).toEqual(['local'])
    expect(closed).toBe(true)
    dispose()
  })

  test('another machine offers its approved folders and takes a path', async () => {
    const roots: string[] = []
    const paths: string[] = []
    const dispose = mount(() => (
      <AddFolderDialog
        projectName="App"
        machines={machines}
        addLocal={async () => 'cancelled'}
        addRoot={async (rootId) => {
          roots.push(rootId)
          return 'That folder is already in another project.'
        }}
        addRemotePath={async (machine, path) => {
          paths.push(`${machine}:${path}`)
          return undefined
        }}
        onClose={() => {}}
      />
    ))
    await settle()
    buttonNamed('Another machine')!.click()
    await settle()
    buttonNamed('app  /home/me/app')!.click()
    await settle()
    expect(roots).toEqual(['root-1'])
    // A refusal stays in the dialog.
    expect(document.body.textContent).toContain('That folder is already in another project.')
    const input = document.querySelector<HTMLInputElement>(
      'input[placeholder="/home/me/code/app"]'
    )!
    input.value = '/home/me/other'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await settle()
    buttonNamed('Add folder')!.click()
    await settle()
    expect(paths).toEqual(['omarchy:/home/me/other'])
    dispose()
  })

  test('with no other machine only this computer can be chosen', async () => {
    const dispose = mount(() => (
      <AddFolderDialog
        projectName="App"
        machines={[]}
        addLocalPath={async () => undefined}
        addRoot={async () => undefined}
        addRemotePath={async () => undefined}
        onClose={() => {}}
      />
    ))
    await settle()
    const another = buttonNamed('Another machine')!
    expect(another.hasAttribute('disabled') || another.hasAttribute('data-disabled')).toBe(true)
    expect(document.querySelector('input[placeholder="/Users/me/code/app"]')).not.toBeNull()
    dispose()
  })
})
