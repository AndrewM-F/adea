// The project picker lists a typed directory once and filters the cached names as the person
// types. A listing that failed used to be cached too, so after one transient failure that folder
// never listed again until the picker was closed: leaving the folder and coming back retried
// nothing. The DOM is registered before the components load because Solid's browser build
// decides what it is when imported.
import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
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

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

const settle = () => pause(5)

function typeInto(input: HTMLInputElement, value: string): void {
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('Project picker browsing', () => {
  test('a folder whose listing failed is listed again when the person comes back to it', async () => {
    const browsed: string[] = []
    let failNext = true
    const execute = async (command: DevCommand): Promise<DevReply> => {
      const base = { schemaVersion: 1 as const, operation: command.operation, requestId: '' }
      if (command.operation === 'dev.project.browse') {
        const partialPath = (command.body as { partialPath: string }).partialPath
        browsed.push(partialPath)
        if (partialPath === '~/work/' && failNext) {
          failNext = false
          return {
            ...base,
            ok: false,
            error: { code: 'unavailable', retryable: true, message: 'Listing failed.' },
          } as DevReply
        }
        return {
          ...base,
          ok: true,
          value: {
            parentPath: `/home/me/${partialPath.slice(2)}`,
            entries: [{ name: 'app', fullPath: `/home/me/${partialPath.slice(2)}app` }],
          },
        } as DevReply
      }
      return { ...base, ok: true, value: { items: [] } } as DevReply
    }
    const container = document.createElement('div')
    document.body.appendChild(container)
    const dispose = render(
      () => (
        <ProjectPicker
          scope={SCOPE}
          execute={execute}
          announce={() => undefined}
          initialQuery="~/work/"
          onImported={() => undefined}
          onClose={() => undefined}
        />
      ),
      container
    )
    for (let tick = 0; tick < 5; tick += 1) await settle()
    expect(document.body.textContent).toContain('This machine is not answering.')
    const input = document.querySelector('input') as HTMLInputElement
    typeInto(input, '~/')
    for (let tick = 0; tick < 5; tick += 1) await settle()
    typeInto(input, '~/work/')
    for (let tick = 0; tick < 5; tick += 1) await settle()
    expect(browsed.filter((path) => path === '~/work/')).toHaveLength(2)
    expect(document.body.textContent).not.toContain('This machine is not answering.')
    dispose()
  })
})

// Feedback (Nov 27): picking a folder in Add project adds it and closes the palette, whether it is
// a listed folder (click or Enter), a typed path (Enter), or the native folder panel. Opening a
// folder to look inside it is Tab, →, or the row's chevron.

type Harness = Readonly<{
  calls: string[]
  imported: (string | undefined)[]
  closed: { count: number }
  dispose: () => void
  input: HTMLInputElement
}>

async function mountPicker(
  options: { initialQuery?: string; pickFolder?: () => Promise<string | null> } = {}
): Promise<Harness> {
  const calls: string[] = []
  const imported: (string | undefined)[] = []
  const closed = { count: 0 }
  const execute = async (command: DevCommand): Promise<DevReply> => {
    const base = { schemaVersion: 1 as const, operation: command.operation, requestId: '' }
    const body = command.body as Record<string, unknown>
    if (command.operation === 'dev.project.browse') {
      const partialPath = body.partialPath as string
      // The listing arrives a little later, as a runtime's does.
      await new Promise((resolve) => setTimeout(resolve, 10))
      const names: Record<string, string[]> = { '~/': ['work'], '~/work/': ['app'] }
      const parentPath = `/home/me/${partialPath.slice(2)}`.replace(/\/$/, '')
      return {
        ...base,
        ok: true,
        value: {
          parentPath,
          entries: (names[partialPath] ?? []).map((name) => ({
            name,
            fullPath: `${parentPath}/${name}`,
          })),
        },
      } as DevReply
    }
    if (command.operation === 'dev.project.authorizeRoot') {
      calls.push(`authorize:${body.absolutePath as string}`)
      return { ...base, ok: true, value: { id: 'root-1' } } as DevReply
    }
    if (command.operation === 'dev.project.import') {
      calls.push('import')
      return { ...base, ok: true, value: {} } as DevReply
    }
    return { ...base, ok: true, value: { items: [] } } as DevReply
  }
  const container = document.createElement('div')
  document.body.appendChild(container)
  const dispose = render(
    () => (
      <ProjectPicker
        scope={SCOPE}
        execute={execute}
        announce={() => undefined}
        {...(options.initialQuery ? { initialQuery: options.initialQuery } : {})}
        {...(options.pickFolder ? { pickFolder: options.pickFolder } : {})}
        onImported={(projectId) => imported.push(projectId)}
        onClose={() => {
          closed.count += 1
        }}
      />
    ),
    container
  )
  for (let tick = 0; tick < 8; tick += 1) await settle()
  const input = document.querySelector('input') as HTMLInputElement
  return { calls, imported, closed, dispose, input }
}

const row = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('[cmdk-item]')].find(
    (item) => item.textContent?.trim() === name
  )

describe('Project picker picks', () => {
  test('a click on a listed folder adds it and closes the palette', async () => {
    const picker = await mountPicker({ initialQuery: '~/work/' })
    row('app')!.click()
    for (let tick = 0; tick < 8; tick += 1) await settle()
    expect(picker.calls).toEqual(['authorize:/home/me/work/app', 'import'])
    expect(picker.closed.count).toBe(1)
    picker.dispose()
  })

  test("a folder row's chevron opens it instead of adding it", async () => {
    const picker = await mountPicker({ initialQuery: '~/' })
    const open = document.querySelector<HTMLButtonElement>('button[aria-label="Open work"]')!
    open.click()
    for (let tick = 0; tick < 8; tick += 1) await settle()
    expect(picker.input.value).toBe('~/work/')
    expect(picker.calls).toEqual([])
    expect(picker.closed.count).toBe(0)
    picker.dispose()
  })

  test('Enter on a typed path adds it and closes, even before its folder has listed', async () => {
    const picker = await mountPicker()
    typeInto(picker.input, '~/work/app')
    flush()
    // At once: the listing of ~/work/ is still on its way.
    picker.input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    for (let tick = 0; tick < 10; tick += 1) await settle()
    expect(picker.calls).toEqual(['authorize:/home/me/work/app', 'import'])
    expect(picker.closed.count).toBe(1)
    picker.dispose()
  })

  test('the native folder panel adds what it picked and closes', async () => {
    const picker = await mountPicker({ pickFolder: async () => '/Users/me/Code/site' })
    const open = [...document.querySelectorAll('button')].find((button) =>
      /Open in Finder|Open folder…/.test(button.textContent ?? '')
    )!
    open.click()
    for (let tick = 0; tick < 8; tick += 1) await settle()
    expect(picker.calls).toEqual(['authorize:/Users/me/Code/site', 'import'])
    expect(picker.closed.count).toBe(1)
    picker.dispose()
  })
})

// A screen reader hears a change only in a region it already knows: one that arrives together with
// its words can stay silent.
test('a note about an empty list is written into a region that was already there', async () => {
  const picker = await mountPicker()
  const regions = [...document.querySelectorAll('[role="status"]')]
  typeInto(picker.input, 'nothing-is-called-this')
  for (let tick = 0; tick < 5; tick += 1) await settle()
  const said = () => regions.map((region) => region.textContent).join('')
  expect(said()).toContain('Nothing matches “nothing-is-called-this”.')
  typeInto(picker.input, '')
  for (let tick = 0; tick < 5; tick += 1) await settle()
  expect(said()).toBe('')
  picker.dispose()
})
