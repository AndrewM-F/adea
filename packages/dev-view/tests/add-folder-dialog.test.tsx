// Add on another machine (adea#316, adea#326): a project gets an instance on this computer or on
// another machine, or a new project is added on a machine. The DOM
// is registered before Solid loads because its browser build decides what it is when imported.
import { afterAll, afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

// Outcomes are toasts; record their titles instead of mounting a toaster. The mock keeps every
// real export, and the real module goes back once this file is done.
const TOAST_MODULE = '@adea-ai/ui/components/ui/toast'
const realToastModule = { ...(await import('@adea-ai/ui/components/ui/toast')) }
const toasts: string[] = []
let toastId = 0
const shown = (title: string) => {
  toasts.push(title)
  return ++toastId
}
mock.module(TOAST_MODULE, () => ({
  ...realToastModule,
  toast: {
    ...realToastModule.toast,
    show: (options: { title: string }) => shown(options.title),
    error: shown,
    warning: shown,
    info: shown,
    success: shown,
    dismiss: () => undefined,
  },
}))

const { render } = await import('@solidjs/web')
const { AddFolderDialog } = await import('../src/sidebar/add-folder-dialog')
const { pause } = await import('./until')

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

afterAll(async () => {
  void mock.module(TOAST_MODULE, () => realToastModule)
  await GlobalRegistrator.unregister()
})

const settle = () => pause(20)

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

const pathField = () =>
  document.querySelector<HTMLInputElement>('input[placeholder="/home/me/code/app"]')!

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
    expect(document.body.textContent).toContain('Add App on a machine')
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
    // A refusal is a toast and the dialog stays open.
    expect(toasts).toContain('That folder is already in another project.')
    expect(document.body.textContent).toContain('Add App on a machine')
    const input = document.querySelector<HTMLInputElement>(
      'input[placeholder="/home/me/code/app"]'
    )!
    input.value = '/home/me/other'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await settle()
    buttonNamed('Add')!.click()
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

  test('without a project it adds a new project on the chosen machine', async () => {
    const roots: string[] = []
    const dispose = mount(() => (
      <AddFolderDialog
        machines={machines}
        initialMachine="omarchy"
        addRoot={async (rootId) => {
          roots.push(rootId)
          return undefined
        }}
        addRemotePath={async () => undefined}
        onClose={() => {}}
      />
    ))
    await settle()
    expect(document.body.textContent).toContain('Add project')
    // No this-computer choice: that is the palette's own folder picker.
    expect(buttonNamed('This computer')).toBeUndefined()
    buttonNamed('app  /home/me/app')!.click()
    await settle()
    expect(roots).toEqual(['root-1'])
    dispose()
  })

  test('choosing another machine lists the folders of that machine', async () => {
    const asked: string[] = []
    const dispose = mount(() => (
      <AddFolderDialog
        machines={[...machines, { ...machines[0]!, machine: 'studio', title: 'Studio', roots: [] }]}
        initialMachine="omarchy"
        browseMachine={(machine) => async (directoryPath) => {
          asked.push(machine)
          const name = `on-${machine}`
          return { parentPath: directoryPath, entries: [{ name, fullPath: directoryPath + name }] }
        }}
        addRoot={async () => undefined}
        addRemotePath={async () => undefined}
        onClose={() => {}}
      />
    ))
    await settle()
    pathField().focus()
    pathField().value = '/home/me/'
    pathField().dispatchEvent(new Event('input', { bubbles: true }))
    await settle()
    expect(document.body.textContent).toContain('on-omarchy')

    const select = document.querySelector('select')!
    select.focus()
    select.value = 'studio'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await settle()
    pathField().focus()
    await settle()
    // The typed path stays; the folders under it are the chosen machine's.
    expect(pathField().value).toBe('/home/me/')
    expect(asked).toEqual(['omarchy', 'studio'])
    expect(document.body.textContent).toContain('on-studio')
    expect(document.body.textContent).not.toContain('on-omarchy')
    dispose()
  })
})
