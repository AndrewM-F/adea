// Hover focus reaches a file just opened in the editor pane. Every open file keeps its editor
// mounted, hidden behind the shown tab, so the pane must not hand the keys back to a hidden
// editor (the one it last had focus in, or the first in the page): the newly shown file takes
// them without a click first. The pane here is wired the way SplitLayout wires its panes.
// The DOM is registered before the components load because Solid's browser build decides what
// it is when it is imported.
import { afterAll, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const runtimes = new Map<string, unknown>()
// The real editor loads CodeMirror and reads the file; this one is just its focus target.
void mock.module('../src/editor/code-editor', () => ({
  CodeEditor: (props: { relativePath: string; runtime: unknown }) => {
    runtimes.set(props.relativePath, props.runtime)
    const element = document.createElement('div')
    element.tabIndex = -1
    element.setAttribute('data-pane-focus-target', '')
    element.setAttribute('data-file', props.relativePath)
    return element
  },
}))

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { focusPaneOnHover, rememberPaneFocus } =
  await import('@adea-ai/ui/components/layout/split-layout/pane-focus')
const { EditorDeck } = await import('../src/editor/editor-deck')
const {
  EMPTY_EDITOR_TABS,
  activateEditorTab,
  closeEditorTab,
  editorTabKey,
  openEditorTab,
  setEditorTabDirty,
} = await import('../src/editor/editor-tabs')
const { until } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

const file = (relativePath: string) => ({
  worktreeId: 'wt-1',
  generation: 1,
  rootIdentity: { mtimeNs: '1', size: '1' },
  relativePath,
  identity: { mtimeNs: '2', size: '3' },
})

/** The pointer moving over `element`, as a mouse with no button held. */
function hover(element: Element) {
  const event = new MouseEvent('pointermove', { bubbles: true, buttons: 0 })
  Object.defineProperties(event, {
    pointerType: { value: 'mouse' },
    movementX: { value: 4 },
    movementY: { value: 0 },
  })
  element.dispatchEvent(event)
}

function mount() {
  const [state, setState] = createSignal(
    openEditorTab(EMPTY_EDITOR_TABS, file('a.ts'), { pin: true })
  )
  // Where the keys stay after a plain open from the Files tree: outside the pane.
  const tree = document.createElement('button')
  tree.textContent = 'Files'
  const host = document.createElement('div')
  document.body.append(tree, host)
  const dispose = render(
    () => (
      <div>
        <section
          data-pane-id="dev-editor-1"
          tabindex={-1}
          onFocusIn={(event) => rememberPaneFocus(event.currentTarget, event.target)}
          onPointerMove={(event) => focusPaneOnHover(event, event.currentTarget, { mode: 'hover' })}
        >
          <EditorDeck
            runtime={'this computer' as never}
            guestRuntime={(sessionId) => `guest of ${sessionId}` as never}
            state={state()}
            onActivate={(key) => setState((current) => activateEditorTab(current, key))}
            onPin={() => undefined}
            onClose={(key) => setState((current) => closeEditorTab(current, key))}
            onDirtyChange={() => undefined}
          />
        </section>
      </div>
    ),
    host
  )
  flush()
  const editorFor = (path: string) => host.querySelector<HTMLElement>(`[data-file="${path}"]`)!
  const update = (next: Parameters<typeof setState>[0]) => {
    setState(next)
    flush()
  }
  return {
    setState: update,
    tree,
    editorFor,
    dispose: () => (dispose(), host.remove(), tree.remove()),
  }
}

const named = (label: string) => document.querySelector<HTMLElement>(`[aria-label="${label}"]`)
const tabs = () => [...document.querySelectorAll<HTMLElement>('[role="tab"]')]

test('a file opened from the sidebar takes hover focus without a click', () => {
  const view = mount()
  // The person worked in a.ts, then opened b.ts from the tree; the keys stayed in the tree.
  view.editorFor('a.ts').focus()
  view.setState((current) => openEditorTab(current, file('b.ts')))
  view.tree.focus()
  const shown = view.editorFor('b.ts')
  expect(shown.closest('[role="tabpanel"]')?.hasAttribute('data-selected')).toBe(true)
  expect(view.editorFor('a.ts').closest('[role="tabpanel"]')?.hasAttribute('data-selected')).toBe(
    false
  )

  hover(shown)
  expect(document.activeElement).toBe(shown)
  view.dispose()
})

test('hover returns to the shown file, not the first editor in the pane', () => {
  const view = mount()
  view.setState((current) => openEditorTab(current, file('b.ts'), { pin: true }))
  view.tree.focus()

  hover(view.editorFor('b.ts'))
  expect(document.activeElement).toBe(view.editorFor('b.ts'))

  // Back to a.ts by its tab: hover from outside now lands in a.ts.
  view.setState((current) => activateEditorTab(current, editorTabKey(file('a.ts'))))
  view.tree.focus()
  hover(view.editorFor('a.ts'))
  expect(document.activeElement).toBe(view.editorFor('a.ts'))
  view.dispose()
})

test('hover keeps focus where it last was inside the shown file', () => {
  const view = mount()
  const shown = view.editorFor('a.ts')
  const field = document.createElement('input')
  shown.append(field)
  field.focus()
  view.tree.focus()

  hover(shown)
  expect(document.activeElement).toBe(field)
  view.dispose()
})

// Closing a tab, or backing out of discarding its edits, removes the focused button; focus used to
// fall on the page. The dot for unsaved edits was drawn only.
test('closing a tab by keyboard moves to the file shown next, and Escape keeps the tab', async () => {
  const view = mount()
  view.setState((current) => openEditorTab(current, file('b.ts'), { pin: true }))
  view.setState((current) => setEditorTabDirty(current, editorTabKey(file('b.ts')), true))
  expect(tabs().map((tab) => tab.textContent)).toEqual(['a.ts', 'b.ts, unsaved changes'])

  named('Close b.ts')!.focus()
  named('Close b.ts')!.click()
  const discard = 'Close b.ts with unsaved changes'
  await until(() => document.activeElement === named(discard), 'focus on Close anyway')
  document.activeElement!.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
  )
  await until(() => document.activeElement === named('Close b.ts'), 'focus back on Close')

  named('Close b.ts')!.click()
  await until(() => document.activeElement === named(discard), 'focus on Close anyway again')
  named(discard)!.click()
  await until(() => tabs().length === 1, 'the tab to close')
  await until(() => document.activeElement === tabs()[0], 'focus on the remaining tab')
  view.dispose()
})

const closeButton = () =>
  document.querySelector<HTMLButtonElement>(
    '[aria-label="Close a.ts"], [aria-label="Close a.ts with unsaved changes"]'
  )!

test('a double click or a held key on Close asks before unsaved edits go, and does not answer', () => {
  const view = mount()
  view.setState((current) => setEditorTabDirty(current, editorTabKey(file('a.ts')), true))
  const click = (detail: number) => {
    closeButton().dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true, detail })
    )
    flush()
  }

  click(1)
  click(2)
  expect(closeButton()?.textContent).toBe('Close anyway')
  // A button is not pressed by a key whose default is prevented.
  const held = new KeyboardEvent('keydown', {
    key: 'Enter',
    repeat: true,
    bubbles: true,
    cancelable: true,
  })
  closeButton().dispatchEvent(held)
  expect(held.defaultPrevented).toBe(true)

  click(1)
  expect(closeButton()).toBeNull()
  view.dispose()
})

test("a Sandbox session's file is a tab of its own, over its guest", () => {
  const view = mount()
  view.setState((current) =>
    openEditorTab(current, { ...file('b.ts'), guestSessionId: 'session-1' }, { pin: true })
  )
  expect(runtimes.get('a.ts')).toBe('this computer')
  expect(runtimes.get('b.ts')).toBe('guest of session-1')
  view.setState((current) => openEditorTab(current, file('b.ts'), { pin: true }))
  expect(document.querySelectorAll('[data-file="b.ts"]')).toHaveLength(2)
  expect(runtimes.get('b.ts')).toBe('this computer')
  view.dispose()
})
