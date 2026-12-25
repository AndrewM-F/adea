import { afterAll, afterEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ChannelSummary } from '@adea-ai/types'

GlobalRegistrator.register({ url: 'http://localhost/' })

const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')
const { delegateEvents, render } = await import('@solidjs/web')
const { createStore } = await import('solid-js')
// Solid delegates these on the document current when a module first loads; in a full run that
// can be an earlier test file's document, so register them on this one.
delegateEvents(['click', 'focusin', 'pointerover'])
const { AgentSidebar } = await import('../../src/agent-sidebar')
const { until } = await import('./until')

let dispose: (() => void) | undefined
let host: import('../../src/agent-sidebar').WorkspaceNavHost = {}
afterEach(() => {
  host = {}
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  jest.useRealTimers()
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 4; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

const channel = (id: string, title: string) =>
  ({
    id,
    kind: 'group',
    lifecycleState: 'active',
    participants: [],
    title,
    updatedAt: '2026-08-30T12:00:00.000Z',
    version: 1,
    workspaceId: 'workspace-1',
  }) as unknown as ChannelSummary

const archived: string[] = []
const markedUnread: string[] = []

/** Delete waits for its Undo window; the tests shorten it unless they press Undo. */
function renderSidebar(
  count: number,
  deleteUndoMs = 0,
  onArchive?: (target: ChannelSummary) => Promise<void>,
  onRename?: (target: ChannelSummary, title: string) => Promise<void>
) {
  archived.length = 0
  markedUnread.length = 0
  const channels = Array.from({ length: count }, (_, index) =>
    channel(`c${index}`, `Topic ${index}`)
  )
  dispose = render(
    () => (
      <AgentSidebar
        view="agent"
        activeWorkspace={undefined}
        host={host}
        agents={[]}
        channelBusy={false}
        mobileOpen
        navigation={{ directAgentChannels: [], groupChannels: channels, projects: [] }}
        readState={[]}
        selectedChannelId={null}
        onArchiveChannel={
          onArchive ??
          (async (target) => {
            archived.push(target.id)
          })
        }
        deleteUndoMs={deleteUndoMs}
        onCreateConversation={() => undefined}
        onMarkAllRead={() => undefined}
        onMarkChannelUnread={async (target) => {
          markedUnread.push(target.id)
        }}
        onOpenAgents={() => undefined}
        onRenameChannel={onRename ?? (async () => undefined)}
        onSelectChannel={() => undefined}
        onToggleMobile={() => undefined}
      />
    ),
    document.body
  )
}

const rowOf = (title: string) =>
  [...document.querySelectorAll('.conventional-conversation-row')].find((row) =>
    row.querySelector('[data-conventional-nav-item]')?.textContent?.includes(title)
  ) as HTMLElement
const control = (label: string) =>
  document.querySelector<HTMLElement>(`button[aria-label="${label}"]`)!
/** Mounted menu triggers (a placeholder draws the same slot, marked as a placeholder). */
const menuTriggers = () =>
  document.querySelectorAll('[data-slot="menu-trigger"]:not([data-row-action-placeholder])')
const menuItem = (name: string) =>
  [...document.querySelectorAll('[role="menuitem"]')].find((item) =>
    item.textContent?.includes(name)
  )

/** Picks a menu item the way a mouse does: press, release, then the click the release makes. */
const choose = (item: HTMLElement) => {
  for (const type of ['pointerdown', 'pointerup'])
    item.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'mouse', button: 0 }))
  item.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }))
}

/** The attributes a control shows to CSS and assistive technology, without generated ids. */
const markup = (element: Element) => {
  const attributes = [...element.attributes]
    .filter(
      (attribute) => attribute.name !== 'id' && attribute.name !== 'data-row-action-placeholder'
    )
    .map((attribute) => `${attribute.name}=${attribute.value}`)
    .toSorted()
  return { tag: element.tagName, attributes, inner: element.innerHTML }
}

test('no row menu, tooltip or action button mounts until the row is used', async () => {
  renderSidebar(40)
  await settle()
  expect(document.querySelectorAll('.conventional-conversation-row')).toHaveLength(40)
  expect(menuTriggers()).toHaveLength(0)
  expect(document.querySelectorAll('[data-row-action-placeholder]')).toHaveLength(80)
  // Keyboard and screen-reader users still find both actions by name.
  expect(control('Conversation options for Topic 7').getAttribute('aria-haspopup')).toBe('menu')
  expect(control('Delete conversation Topic 7').tagName).toBe('BUTTON')

  // A mouse over one row mounts that row's controls only.
  rowOf('Topic 3').dispatchEvent(
    new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' })
  )
  await settle()
  expect(menuTriggers()).toHaveLength(1)
  expect(
    control('Conversation options for Topic 3').hasAttribute('data-row-action-placeholder')
  ).toBe(false)
  expect(document.querySelectorAll('[data-row-action-placeholder]')).toHaveLength(78)

  // A touch reports `over` with its press; it waits for the press itself.
  rowOf('Topic 4').dispatchEvent(
    new PointerEvent('pointerover', { bubbles: true, pointerType: 'touch' })
  )
  await settle()
  expect(menuTriggers()).toHaveLength(1)
})

test('a placeholder draws the same control as the one that replaces it', async () => {
  renderSidebar(2)
  await settle()
  const options = markup(control('Conversation options for Topic 1'))
  const remove = markup(control('Delete conversation Topic 1'))
  ;(rowOf('Topic 1').querySelector('[data-conventional-nav-item]') as HTMLElement).focus()
  await settle()
  expect(menuTriggers()).toHaveLength(1)
  expect(markup(control('Conversation options for Topic 1'))).toEqual(options)
  expect(markup(control('Delete conversation Topic 1'))).toEqual(remove)
})

test('the first press on a placeholder opens the menu or runs the action', async () => {
  renderSidebar(3)
  await settle()
  control('Conversation options for Topic 2').click()
  await settle()
  expect(menuTriggers()).toHaveLength(1)
  expect(menuItem('Rename')).toBeDefined()
  // The open menu is the one the visible trigger owns: the row builds its controls once.
  const trigger = control('Conversation options for Topic 2')
  expect(trigger.getAttribute('aria-expanded')).toBe('true')
  const menus = document.querySelectorAll('[role="menu"]')
  expect(menus).toHaveLength(1)
  expect(menus[0]!.id.startsWith(trigger.id.replace(/-trigger$/, ''))).toBe(true)

  control('Delete conversation Topic 0').click()
  await settle()
  expect(archived).toEqual(['c0'])
  expect(rowOf('Topic 0')).toBeUndefined()
})

// Undo itself lives in the shared toast, a global store across test files; the e2e tour presses it.
test('Delete hides the row at once and keeps focus in the list, archiving nothing yet', async () => {
  renderSidebar(3, 60_000)
  await settle()
  control('Delete conversation Topic 1').focus()
  await settle()
  control('Delete conversation Topic 1').click()
  await settle()
  expect(rowOf('Topic 1')).toBeUndefined()
  // Focus moves to the next conversation instead of falling to the page.
  expect(document.activeElement?.textContent).toContain('Topic 2')
  // Nothing is archived while Undo is offered.
  expect(archived).toEqual([])
})

test('a delete still waiting is sent when the sidebar goes away', async () => {
  renderSidebar(2, 60_000)
  await settle()
  control('Delete conversation Topic 0').click()
  await settle()
  expect(archived).toEqual([])
  dispose?.()
  dispose = undefined
  await settle()
  expect(archived).toEqual(['c0'])
})

// The app's archive is a query mutation, which writes its state the moment it starts. The toast
// closes its Undo by disposing it, and leaving the sidebar disposes it too, so the delete is sent
// from a cleanup, where Solid refuses a reactive write; the archive must still go out.
test('a delete sent from a cleanup can write reactive state as it starts', async () => {
  const [, setStatus] = createStore({ status: 'idle' })
  const started: string[] = []
  renderSidebar(2, 60_000, async (target) => {
    setStatus((draft) => {
      draft.status = 'pending'
    })
    started.push(target.id)
  })
  await settle()
  control('Delete conversation Topic 0').click()
  await settle()
  dispose?.()
  dispose = undefined
  await settle()
  expect(started).toEqual(['c0'])
})

test('keyboard focus on a placeholder moves to the real control', async () => {
  renderSidebar(2)
  await settle()
  const placeholder = control('Conversation options for Topic 0')
  placeholder.focus()
  await settle()
  const real = control('Conversation options for Topic 0')
  expect(real).not.toBe(placeholder)
  expect(real.hasAttribute('data-row-action-placeholder')).toBe(false)
  expect(document.activeElement).toBe(real)
})

test('the options menu leads each item with its icon and ends with Delete', async () => {
  renderSidebar(2)
  await settle()
  control('Conversation options for Topic 1').click()
  await settle()
  const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
  expect(items.map((item) => item.dataset.menuItemId)).toEqual([
    'rename',
    'copy-link',
    'mark-unread',
    'delete',
  ])
  for (const item of items) expect(item.querySelector('svg')).not.toBeNull()
  choose(items[3]!)
  await settle()
  expect(archived).toEqual(['c1'])
})

test('a right-click on a conversation opens its options at the pointer', async () => {
  renderSidebar(3)
  await settle()
  const item = rowOf('Topic 2').querySelector('[data-conventional-nav-item]') as HTMLElement
  item.dispatchEvent(
    new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })
  )
  await settle()
  const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
  expect(items.map((entry) => entry.dataset.menuItemId)).toEqual([
    'rename',
    'copy-link',
    'mark-unread',
    'delete',
  ])
  choose(items[3]!)
  await settle()
  expect(archived).toEqual(['c2'])
})

test('Mark unread in a conversation menu marks that conversation unread', async () => {
  renderSidebar(2)
  await settle()
  control('Conversation options for Topic 0').click()
  await settle()
  choose(menuItem('Mark unread') as HTMLElement)
  await settle()
  expect(markedUnread).toEqual(['c0'])
})

/** Copies a conversation's link from its menu, and returns it. */
const copyLink = async (): Promise<URL> => {
  const copied: string[] = []
  const native = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (text: string) => void copied.push(text) },
  })
  try {
    renderSidebar(2)
    await settle()
    control('Conversation options for Topic 1').click()
    await settle()
    choose(menuItem('Copy link') as HTMLElement)
    await settle()
    return new URL(copied[0]!)
  } finally {
    if (native) Object.defineProperty(navigator, 'clipboard', native)
    else Reflect.deleteProperty(navigator, 'clipboard')
  }
}

test('a copied conversation link names its workspace, so it opens from any other', async () => {
  const query = (await copyLink()).searchParams
  expect([query.get('workspace'), query.get('channel')]).toEqual(['workspace-1', 'c1'])
})

test('a conversation link copied in the desktop app opens on the web', async () => {
  host = { linkOrigin: () => 'https://app.example.com' }
  const link = await copyLink()
  expect(link.origin).toBe('https://app.example.com')
  expect(link.searchParams.get('channel')).toBe('c1')
})

test('a conversation link copied in Virtual view or a pop-out window opens Agent view', async () => {
  const before = window.location.href
  window.history.replaceState(null, '', '/?view=virtual&scene=work&adeaWindow=w1&thread=t')
  try {
    expect((await copyLink()).search).toBe('?workspace=workspace-1&channel=c1&view=agent')
  } finally {
    window.history.replaceState(null, '', before)
  }
})

const renameDialog = () => document.querySelector<HTMLElement>('[role="dialog"]')
const openRename = async (title: string) => {
  control(`Conversation options for ${title}`).click()
  await settle()
  choose(menuItem('Rename') as HTMLElement)
  await until(() => renameDialog() !== null, 'the rename dialog')
}
const closeRename = async () => {
  renameDialog()!.querySelector<HTMLElement>('button[aria-label="Close"]')!.click()
  await until(() => renameDialog() === null, 'the dialog to close')
}
const renameField = () => renameDialog()?.querySelector<HTMLInputElement>('input[name="title"]')

test('a rename that answers late leaves the next conversation’s dialog open', async () => {
  const save = Promise.withResolvers<void>()
  renderSidebar(2, 0, undefined, () => save.promise)
  await settle()
  await openRename('Topic 0')
  renameDialog()!.querySelector('form')!.requestSubmit()
  await closeRename()
  await openRename('Topic 1')
  save.resolve()
  await settle()
  expect(renameField()?.value).toBe('Topic 1')
})

test('a rename that fails after its dialog closed says so', async () => {
  const save = Promise.withResolvers<void>()
  renderSidebar(2, 0, undefined, () => save.promise)
  await settle()
  await openRename('Topic 0')
  renameDialog()!.querySelector('form')!.requestSubmit()
  await closeRename()
  clearRecordedToasts()
  save.reject(new Error('offline'))
  await settle()
  expect(recordedTitles()).toEqual(['Conversation could not be renamed.'])
})

test('the delete button names the conversation, and its tooltip says Delete conversation', async () => {
  renderSidebar(1)
  await settle()
  control('Delete conversation Topic 0').focus()
  await settle()
  const real = control('Delete conversation Topic 0')
  expect(real.hasAttribute('data-row-action-placeholder')).toBe(false)
  jest.useFakeTimers()
  real.dispatchEvent(new PointerEvent('pointerenter', { bubbles: true }))
  real.dispatchEvent(new FocusEvent('focus'))
  // The tooltip opens after a rest: a fake clock passes it.
  await jest.advanceTimersByTimeAsync(900)
  const tip = document.querySelector('[role="tooltip"]')
  expect(tip?.textContent).toBe('Delete conversation')
})
