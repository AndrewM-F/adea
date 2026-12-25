// Add project on another of the person's machines (an account or paired machine): the same picker
// runs against that machine's scope, and offers only its folders. Cloning and New project need the
// forge sign-ins and the Git setup of the machine's own window, so they are not offered there, and
// a pasted Git URL is read as a path, not a clone. The DOM is registered before the components
// load because Solid's browser build decides what it is when imported.
import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { ProjectPicker } = await import('../src/sidebar/project-picker')
const { pause } = await import('./until')

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const WINDOWS: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-0000000000aa',
}

const settle = () => pause(5)

function typeInto(input: HTMLInputElement, value: string): void {
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

const folder = (name: string, state: string) => ({
  id: name,
  label: name,
  kind: 'repository',
  canonicalRoot: `C:\\work\\${name}`,
  state,
})

async function mount(remoteTitle?: string, bookmarks?: (cursor?: unknown) => unknown) {
  const commands: DevCommand[] = []
  const execute = async (command: DevCommand): Promise<DevReply> => {
    commands.push(command)
    const base = { schemaVersion: 1 as const, operation: command.operation, requestId: '' }
    if (command.operation === 'dev.project.browse')
      return {
        ...base,
        ok: true,
        value: { parentPath: 'C:\\Users\\me\\', entries: [] },
      } as DevReply
    const value =
      command.operation === 'dev.project.bookmarks'
        ? bookmarks?.((command.body as { cursor?: unknown }).cursor)
        : undefined
    return { ...base, ok: true, value: value ?? { items: [] } } as DevReply
  }
  const container = document.createElement('div')
  document.body.appendChild(container)
  const dispose = render(
    () => (
      <ProjectPicker
        scope={WINDOWS}
        execute={execute}
        announce={() => undefined}
        {...(remoteTitle ? { remoteTitle } : {})}
        onImported={() => undefined}
        onClose={() => undefined}
      />
    ),
    container
  )
  for (let tick = 0; tick < 5; tick += 1) await settle()
  return {
    commands,
    text: () => document.body.textContent ?? '',
    input: () => document.querySelector('input') as HTMLInputElement,
    dispose: () => {
      dispose()
      container.remove()
    },
  }
}

describe('Add project on another machine', () => {
  test('offers only that machine’s folders, read in its scope', async () => {
    const picker = await mount('Windows PC')
    expect(picker.text()).toContain('Folder on Windows PC')
    for (const absent of ['New project', 'GitHub repository', 'GitLab repository', 'Git URL'])
      expect(picker.text()).not.toContain(absent)
    expect(picker.commands.length).toBeGreaterThan(0)
    for (const command of picker.commands) {
      expect(command.scope).toEqual(WINDOWS)
      expect(['dev.project.bookmarks', 'dev.project.browse']).toContain(command.operation)
    }
    picker.dispose()
  })

  test('lists a folder in use that is past the first page of folders', async () => {
    const picker = await mount('Windows PC', (cursor) =>
      cursor === undefined
        ? { items: [folder('removed', 'revoked')], nextCursor: 'MTAw' }
        : { items: [folder('current', 'active')] }
    )
    expect(picker.text()).toContain('current')
    expect(picker.text()).not.toContain('removed')
    picker.dispose()
  })

  test('a pasted Git URL offers no clone there', async () => {
    const picker = await mount('Windows PC')
    typeInto(picker.input(), 'https://gitlab.com/adea-ai/ade/adea.git')
    for (let tick = 0; tick < 3; tick += 1) await settle()
    expect(picker.text()).not.toContain('Clone ')
    picker.dispose()
  })

  test('this computer keeps every source', async () => {
    const picker = await mount()
    expect(picker.text()).toContain('Local folder')
    expect(picker.text()).toContain('GitHub repository')
    picker.dispose()
  })
})
