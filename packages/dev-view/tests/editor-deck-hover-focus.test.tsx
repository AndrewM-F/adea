// Hover focus reaches a file just opened in the editor pane. Every open file keeps its editor
// mounted, hidden behind the shown tab, so the pane must not hand the keys back to a hidden
// editor (the one it last had focus in, or the first in the page): the newly shown file takes
// them without a click first. The pane here is wired the way SplitLayout wires its panes.
// The DOM is registered before the components load because Solid's browser build decides what
// it is when it is imported.
import { afterAll, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

// The real editor loads CodeMirror and reads the file; this one is just its focus target.
void mock.module('../src/editor/code-editor', () => ({
  CodeEditor: (props: { relativePath: string }) => {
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
const { EMPTY_EDITOR_TABS, activateEditorTab, editorTabKey, openEditorTab } =
  await import('../src/editor/editor-tabs')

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
            runtime={{} as never}
            state={state()}
            onActivate={(key) => setState((current) => activateEditorTab(current, key))}
            onPin={() => undefined}
            onClose={() => undefined}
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
