// The Settings sidebar's search field: typing ranks the settings table in place, the arrow keys
// move through the results, Enter or a click picks one, and Escape clears the field before it
// would close the dialog.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
await import('../fixtures/built-in-apps')

await import('../fixtures/built-in-apps')
const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { SettingsNavigationSearch, SettingsSearchField, stepResult } =
  await import('../../src/settings-search-field')
const { searchSettingsStrict } = await import('../../src/settings-search')

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

function mount() {
  const picked: string[] = []
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(
    render(() => <SettingsSearchField onPick={(entry) => picked.push(entry.id)} />, container)
  )
  const input = container.querySelector<HTMLInputElement>('input[aria-label="Search settings"]')!
  const type = (value: string) => {
    input.value = value
    input.dispatchEvent(new Event('input', { bubbles: true }))
    flush()
  }
  const key = (name: string) => {
    const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })
    input.dispatchEvent(event)
    flush()
    return event
  }
  const rows = () => [...container.querySelectorAll<HTMLButtonElement>('[data-slot="list-row"]')]
  return { container, input, type, key, rows, picked }
}

describe('stepResult', () => {
  test('wraps at either end and stays at 0 with no results', () => {
    expect(stepResult(0, 1, 3)).toBe(1)
    expect(stepResult(2, 1, 3)).toBe(0)
    expect(stepResult(0, -1, 3)).toBe(2)
    expect(stepResult(0, 1, 0)).toBe(0)
  })
})

describe('Settings search field', () => {
  test('shows nothing until typed, then ranked matches with their section', () => {
    const { container, type, rows } = mount()
    expect(rows()).toHaveLength(0)
    type('open at login')
    expect(rows()[0]?.textContent).toContain('Open at login')
    expect(rows()[0]?.getAttribute('aria-description')).toBe('Account & app')
    type('zzzqqq')
    expect(container.textContent).toContain('No matches')
  })

  test('only the closest kind of match is listed', () => {
    const { type, rows } = mount()
    type('notif')
    const titles = rows().map((row) => row.textContent ?? '')
    expect(titles.length).toBeGreaterThan(0)
    for (const title of titles) expect(title.toLowerCase()).toMatch(/notif|sound|errors/)
    expect(titles.join(' ')).not.toContain('Composer')
    expect(titles.join(' ')).not.toContain('Name conversations from')
    // With no word match, a section name still finds its rows.
    expect(
      searchSettingsStrict('device sync').every((entry) => entry.section === 'device-sync')
    ).toBe(true)
  })

  test('letters in order find a label (typo tolerance)', () => {
    const { type, rows } = mount()
    type('opn login')
    expect(rows()[0]?.textContent).toContain('Open at login')
  })

  test('Enter picks the highlighted result; arrows move the highlight', () => {
    const { type, key, rows, picked, input } = mount()
    type('notify')
    expect(rows().length).toBeGreaterThan(1)
    key('ArrowDown')
    expect(rows()[1]!.getAttribute('aria-current')).toBe('true')
    key('Enter')
    expect(picked).toEqual([searchSettingsStrict('notify', 12)[1]!.id])
    expect(input.value).toBe('')
  })

  test('keys that belong to an input method neither pick a result nor clear the field', () => {
    const { type, picked, input } = mount()
    type('notify')
    for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
      for (const name of ['Enter', 'Escape']) {
        input.dispatchEvent(
          new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init })
        )
        flush()
      }
    }
    expect(picked).toEqual([])
    expect(input.value).toBe('notify')
  })

  test('a click picks a result', () => {
    const { type, rows, picked } = mount()
    type('vscode')
    rows()[0]!.click()
    flush()
    expect(picked).toEqual(['account.default-editor'])
  })

  test('Escape clears a query and stops there; on an empty field it passes through', () => {
    const { type, key, input, rows } = mount()
    type('sound')
    const first = key('Escape')
    expect(first.defaultPrevented).toBe(true)
    expect(input.value).toBe('')
    expect(rows()).toHaveLength(0)
    expect(key('Escape').defaultPrevented).toBe(false)
  })
})

describe('Settings search field, for the keyboard', () => {
  test('the field names the result the arrows are on, which Enter picks', () => {
    const { type, key, rows, input } = mount()
    const named = () => {
      const id = input.getAttribute('aria-activedescendant')
      return id === null ? undefined : document.getElementById(id)
    }
    expect(input.hasAttribute('aria-activedescendant')).toBe(false)
    type('notify')
    expect(named() === rows()[0]).toBe(true)
    key('ArrowDown')
    expect(named() === rows()[1]).toBe(true)
    type('zzzqqq')
    expect(input.hasAttribute('aria-activedescendant')).toBe(false)
  })

  test('picking a result moves focus to the setting itself', async () => {
    const { type, key } = mount()
    const section = document.createElement('div')
    section.setAttribute('role', 'tabpanel')
    section.id = 'settings-content-account'
    section.innerHTML =
      '<div data-slot="settings-row"><div data-slot="settings-row-content"><span data-slot="settings-row-label">Open at login</span></div>' +
      '<button data-slot="settings-row-help">About</button><button id="wanted">On</button></div>'
    document.body.appendChild(section)
    type('open at login')
    key('Enter')
    await Promise.resolve()
    expect(document.activeElement?.id).toBe('wanted')
  })
})

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))

/** The framework's open Settings dialog: its section list beside the panels. */
function settingsDialog(sections: readonly string[], selected: string) {
  const dialog = document.createElement('div')
  dialog.setAttribute('role', 'dialog')
  dialog.tabIndex = -1
  const root = document.createElement('div')
  root.dataset.navigationLayout = 'rail'
  const nav = document.createElement('div')
  nav.dataset.slot = 'settings-navigation'
  const panels = document.createElement('div')
  panels.dataset.slot = 'settings-layout-panels'
  const tabs = sections.map((section) => {
    const tab = document.createElement('button')
    tab.setAttribute('role', 'tab')
    tab.textContent = section
    nav.append(tab)
    return tab
  })
  const open = (section: string) => {
    for (const tab of tabs) tab.setAttribute('aria-selected', String(tab.textContent === section))
    panels.replaceChildren(document.createElement('p'))
  }
  open(selected)
  root.append(nav, panels)
  dialog.append(root)
  document.body.append(dialog)
  const container = document.createElement('div')
  document.body.append(container)
  const mountSearch = () => {
    disposers.push(render(() => <SettingsNavigationSearch onPick={() => undefined} />, container))
    flush()
  }
  return {
    dialog,
    nav,
    panels,
    open,
    mountSearch,
    tab: (name: string) => tabs[sections.indexOf(name)]!,
  }
}

describe('Settings navigation follows the open page', () => {
  test('the open section is scrolled into the space the field leaves', async () => {
    const { nav, tab, mountSearch } = settingsDialog(['account', 'voice'], 'voice')
    nav.getBoundingClientRect = () => new DOMRect(0, 40, 200, 100)
    tab('voice').getBoundingClientRect = () => new DOMRect(0, 130, 200, 30)
    mountSearch()
    await nextFrame()
    // 20 to the row's edge and 8 for its focus ring.
    expect(nav.scrollTop).toBe(28)
  })

  test('in a narrow window, focus goes to the dropdown of the group a link opened', async () => {
    const { dialog, nav, mountSearch } = settingsDialog([], '')
    nav.parentElement!.dataset.navigationLayout = 'menus'
    const [first, second] = ['Machines', 'Workspaces'].map((group) => {
      const button = document.createElement('button')
      button.textContent = group
      nav.append(button)
      return button
    })
    /** Marks the group that holds the open section and names the section in it. */
    const open = (group: HTMLButtonElement, section: string) => {
      for (const button of [first!, second!]) button.removeAttribute('aria-current')
      group.setAttribute('aria-current', 'true')
      const name = document.createElement('span')
      name.id = `settings-trigger-${section}`
      group.replaceChildren(name)
    }
    open(first!, 'machines')
    first!.focus()
    mountSearch()
    await nextFrame()
    open(second!, 'workspaces')
    await nextFrame()
    await nextFrame()
    expect(document.activeElement).toBe(second!)
    // Another section of the same group, opened by a button that went with its page.
    dialog.focus()
    open(second!, 'workspace-general')
    await nextFrame()
    await nextFrame()
    expect(document.activeElement).toBe(second!)
  })

  test('focus goes from the old section to the one a link opened', async () => {
    const { open, tab, mountSearch } = settingsDialog(['account', 'voice'], 'account')
    tab('account').focus()
    mountSearch()
    await nextFrame()
    open('voice')
    await nextFrame()
    await nextFrame()
    expect(document.activeElement).toBe(tab('voice'))
  })

  test('focus goes to the open section when the button that opened it is gone', async () => {
    const { open, panels, tab, mountSearch } = settingsDialog(['agents', 'providers'], 'agents')
    const button = document.createElement('button')
    panels.append(button)
    button.focus()
    mountSearch()
    await nextFrame()
    open('providers')
    await nextFrame()
    await nextFrame()
    expect(document.activeElement).toBe(tab('providers'))
  })

  test('focus in the search field stays there', async () => {
    const { dialog, open, mountSearch } = settingsDialog(['account', 'voice'], 'account')
    mountSearch()
    await nextFrame()
    const input = dialog.querySelector<HTMLInputElement>('input')!
    input.focus()
    open('voice')
    await nextFrame()
    await nextFrame()
    expect(document.activeElement).toBe(input)
  })
})

describe('Settings navigation search placement', () => {
  test('places the field once per frame, however many DOM batches the page makes', async () => {
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    const root = document.createElement('div')
    root.dataset.navigationLayout = 'rail'
    const nav = document.createElement('div')
    nav.dataset.slot = 'settings-navigation'
    const panels = document.createElement('div')
    panels.dataset.slot = 'settings-layout-panels'
    root.append(nav, panels)
    dialog.append(root)
    document.body.append(dialog)
    const container = document.createElement('div')
    document.body.append(container)
    disposers.push(render(() => <SettingsNavigationSearch onPick={() => undefined} />, container))
    flush()
    await nextFrame()
    expect(root.querySelector('[data-slot="settings-search"]')).not.toBeNull()

    // Count the document queries that place the field (its selector names the navigation).
    const query = document.querySelector.bind(document)
    let placements = 0
    document.querySelector = ((selector: string) => {
      if (selector.includes('settings-navigation')) placements++
      return query(selector)
    }) as typeof document.querySelector
    try {
      for (let index = 0; index < 20; index++) {
        document.body.append(document.createElement('span'))
        await Promise.resolve()
      }
      expect(placements).toBe(0)
      await nextFrame()
      expect(placements).toBe(1)
    } finally {
      document.querySelector = query
    }
  })
})
