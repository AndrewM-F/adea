// PathPicker, the one path field the app shares: a typed `~/` lists the folders there through the
// browse op, ↑↓ and Enter pick one (absolute), Tab opens one, Esc closes the list, Browse runs the
// native picker, and in file mode a folder row is a step toward the file, never the pick. The DOM
// is registered before the components load because Solid's browser build decides what it is when
// imported.
import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { PathPicker } = await import('../src/path-picker/path-picker')
const { pause } = await import('./until')

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})
type PathBrowse = import('../src/path-picker/path-browser').PathBrowse

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let tick = 0; tick < 5; tick += 1) await pause(5)
}

const HOME = '/home/me'
/** A fake `dev.project.browse`: `~/` holds work and notes, `~/work/` holds app. */
function fakeBrowse(listed: string[] = []): PathBrowse {
  const folders: Record<string, string[]> = { '~/': ['notes', 'work'], '~/work/': ['app'] }
  return async (directoryPath) => {
    listed.push(directoryPath)
    const names = folders[directoryPath]
    if (!names) throw new Error('No such folder.')
    const parentPath = `${HOME}/${directoryPath.slice(2).replace(/\/$/, '')}`.replace(/\/$/, '')
    return {
      parentPath,
      entries: names.map((name) => ({ name, fullPath: `${parentPath}/${name}` })),
    }
  }
}

function mount(options: {
  initial?: string
  mode?: 'folder' | 'file'
  browse?: PathBrowse
  pick?: () => Promise<string | null>
}) {
  const commits: string[] = []
  const [value, setValue] = createSignal(options.initial ?? '')
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(
    render(
      () => (
        <PathPicker
          aria-label="Folder"
          value={value()}
          onValueChange={setValue}
          onCommit={(path) => commits.push(path)}
          {...(options.mode ? { mode: options.mode } : {})}
          {...(options.browse ? { browse: options.browse } : {})}
          {...(options.pick ? { pick: options.pick } : {})}
        />
      ),
      container
    )
  )
  const input = container.querySelector('input') as HTMLInputElement
  return { container, input, value, commits }
}

function type(input: HTMLInputElement, text: string) {
  input.value = text
  input.dispatchEvent(new Event('input', { bubbles: true }))
  flush()
}
function press(input: HTMLInputElement, key: string) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
  input.dispatchEvent(event)
  flush()
  return event
}
const options = (container: HTMLElement) =>
  [...container.querySelectorAll('[role="option"]')].map((row) => row.textContent?.trim())

describe('PathPicker', () => {
  test('a typed ~/ lists its folders and Enter on one commits its absolute path', async () => {
    const listed: string[] = []
    const { container, input, commits, value } = mount({ browse: fakeBrowse(listed) })
    input.focus()
    flush()
    type(input, '~/')
    await settle()
    expect(listed).toEqual(['~/'])
    expect(input.getAttribute('role')).toBe('combobox')
    expect(input.getAttribute('aria-expanded')).toBe('true')
    // The field points at the list it drives.
    const list = document.getElementById(input.getAttribute('aria-controls')!)
    expect(list?.getAttribute('role')).toBe('listbox')
    expect(options(container)).toEqual(['notes', 'work'])
    type(input, '~/w')
    await settle()
    // Typing within the directory filters the cached names; nothing is listed again.
    expect(listed).toEqual(['~/'])
    expect(options(container)).toEqual(['work'])
    press(input, 'ArrowDown')
    const activeId = input.getAttribute('aria-activedescendant')!
    expect(document.getElementById(activeId)?.textContent?.trim()).toBe('work')
    // The field's highlight shows on the row while focus stays in the field.
    expect(document.getElementById(activeId)?.hasAttribute('data-highlighted')).toBe(true)
    const enter = press(input, 'Enter')
    expect(enter.defaultPrevented).toBe(true)
    expect(commits).toEqual([`${HOME}/work`])
    expect(value()).toBe(`${HOME}/work`)
    // The pick closes the list.
    expect(container.querySelector('[role="listbox"]')).toBeNull()
  })

  test('Tab opens the only match, and a click on a folder commits it', async () => {
    const { container, input, commits, value } = mount({ browse: fakeBrowse() })
    input.focus()
    flush()
    type(input, '~/wo')
    await settle()
    const tab = press(input, 'Tab')
    expect(tab.defaultPrevented).toBe(true)
    expect(value()).toBe('~/work/')
    await settle()
    expect(options(container)).toEqual(['..', 'app'])
    const app = [...container.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (row) => row.textContent?.trim() === 'app'
    )!
    app.click()
    expect(commits).toEqual([`${HOME}/work/app`])
  })

  test('Enter on a typed folder path commits the folder it names', async () => {
    const { input, commits } = mount({ browse: fakeBrowse() })
    input.focus()
    flush()
    type(input, '~/work/')
    await settle()
    press(input, 'Enter')
    expect(commits).toEqual([`${HOME}/work`])
  })

  test('Esc closes the list before it reaches a dialog around the field', async () => {
    const { container, input } = mount({ browse: fakeBrowse() })
    input.focus()
    flush()
    type(input, '~/')
    await settle()
    expect(container.querySelector('[role="listbox"]')).not.toBeNull()
    const escape = press(input, 'Escape')
    expect(escape.defaultPrevented).toBe(true)
    expect(container.querySelector('[role="listbox"]')).toBeNull()
    // With the list closed, Esc is left alone.
    expect(press(input, 'Escape').defaultPrevented).toBe(false)
  })

  test('focus in the list keeps it open, and Esc there returns to the field', async () => {
    const { container, input } = mount({ browse: fakeBrowse() })
    input.focus()
    flush()
    type(input, '~/')
    await settle()
    const list = container.querySelector<HTMLElement>('[role="listbox"]')!
    list.focus()
    flush()
    expect(container.querySelector('[role="listbox"]')).not.toBeNull()
    const escape = list.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    )
    flush()
    expect(escape).toBe(false)
    expect(container.querySelector('[role="listbox"]')).toBeNull()
    expect(input.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(input)
  })

  test('Browse runs the native picker and commits what it picked', async () => {
    const { container, commits, value } = mount({ pick: async () => '/Users/me/Code' })
    const browse = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Browse for a folder"]'
    )!
    browse.click()
    await settle()
    expect(commits).toEqual(['/Users/me/Code'])
    expect(value()).toBe('/Users/me/Code')
  })

  test('without a native picker there is no Browse button', () => {
    const { container } = mount({ browse: fakeBrowse() })
    expect(container.querySelector('button[aria-label="Browse for a folder"]')).toBeNull()
  })

  test('in file mode a folder row is a step toward the file, never the pick', async () => {
    const { container, input, commits, value } = mount({ mode: 'file', browse: fakeBrowse() })
    expect(container.querySelector('button')).toBeNull()
    input.focus()
    flush()
    type(input, '~/w')
    await settle()
    press(input, 'ArrowDown')
    press(input, 'Enter')
    expect(commits).toEqual([])
    expect(value()).toBe('~/work/')
    type(input, '~/work/key.pem')
    press(input, 'Enter')
    expect(commits).toEqual(['~/work/key.pem'])
  })

  test('a listing that failed says so and is asked for again on return', async () => {
    let fail = true
    const listed: string[] = []
    const browse: PathBrowse = async (directoryPath) => {
      listed.push(directoryPath)
      if (fail) {
        fail = false
        throw new Error('Listing failed.')
      }
      return fakeBrowse()(directoryPath)
    }
    const { container, input } = mount({ browse })
    input.focus()
    flush()
    type(input, '~/')
    await settle()
    expect(container.textContent).toContain('Listing failed.')
    type(input, '/')
    await settle()
    type(input, '~/')
    await settle()
    expect(listed.filter((path) => path === '~/')).toHaveLength(2)
    expect(options(container)).toEqual(['notes', 'work'])
  })

  test('the arrows bring the row they reach into view', async () => {
    const { input } = mount({ browse: fakeBrowse() })
    input.focus()
    flush()
    type(input, '~/')
    await settle()
    const scrolled: string[] = []
    const original = HTMLElement.prototype.scrollIntoView
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      scrolled.push(this.textContent?.trim() ?? '')
    }
    try {
      press(input, 'ArrowDown')
      press(input, 'ArrowDown')
    } finally {
      HTMLElement.prototype.scrollIntoView = original
    }
    expect(scrolled).toEqual(['notes', 'work'])
  })
})
