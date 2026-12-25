// What a save, a reload and an outside write do to the text in an open editor, against a disk that
// refuses a write whose expected identity is not the file's (as the host does). The DOM is
// registered before the components load because Solid's browser build decides what it is when it is
// imported.
import { afterAll, afterEach, expect, test } from 'bun:test'
import type { DevCommand, FileIdentity } from '@adea-ai/types/dev-runtime'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { EditorView } = await import('@codemirror/view')
const { undo } = await import('@codemirror/commands')
const { CodeEditor } = await import('../src/editor/code-editor')
const { DEFAULT_EDITOR_PREFERENCES, setEditorPreferences } =
  await import('../src/editor/editor-preferences')
const { pause, promisesSettled, until } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

const scope = { accountId: 'account-1', workspaceId: 'workspace-1', runtimeNodeId: 'node-1' }
const rootIdentity = { device: 'd', inode: 'root', mtimeNs: '1', size: '4096' }
const ABSENT: FileIdentity = { mtimeNs: '0', size: '0' }
const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** Over the 256 KiB a single read or write carries. */
const large = (letter: string) => `${letter.repeat(300 * 1024)}\n`

let names = 0
const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  setEditorPreferences(DEFAULT_EDITOR_PREFERENCES)
})

const refusal = (code: string) => ({ ok: false, error: { code, message: code } })

/** One file on a disk of its own, and the runtime that serves it. */
function disk(initial: string, extension = 'txt') {
  let text: string | undefined = initial
  let serial = 1
  const listeners = new Set<(event: unknown) => void>()
  const held: (() => void)[] = []
  const file = {
    relativePath: `file-${(names += 1)}.${extension}`,
    holdWrites: false,
    encoding: 'utf8',
    text: () => text,
    identity: (): FileIdentity =>
      text === undefined
        ? ABSENT
        : {
            device: 'd',
            inode: '42',
            mtimeNs: String(1_000 + serial),
            size: String(encoder.encode(text).byteLength),
          },
    /** Another program writes the file, or deletes it. */
    change(next: string | undefined) {
      text = next
      serial += 1
    },
    /** The watcher's push for the folder the file is in. */
    push(directories: readonly string[] | 'all' = ['']) {
      for (const listener of listeners)
        listener({
          worktreeId: 'worktree-1',
          generation: 1,
          revision: serial,
          reason: 'tree_changed',
          directories,
        })
    },
    /** Lets every write held so far reach the disk, in the order they were sent. */
    release() {
      for (const run of held.splice(0)) run()
    },
    waiting: () => held.length,
    /** What Git reports as not staged. */
    hunks: [] as readonly unknown[],
    runtime: undefined as never,
  }
  const same = (pin: FileIdentity | undefined) =>
    pin?.mtimeNs === file.identity().mtimeNs && pin.size === file.identity().size
  const write = (body: { expectedIdentity: FileIdentity; content: Uint8Array }) => {
    if (!same(body.expectedIdentity)) return refusal('file_changed')
    file.change(decoder.decode(body.content))
    return { ok: true, value: { entry: { identity: file.identity() } } }
  }
  file.runtime = {
    state: () => ({ status: 'ready' }),
    preferenceScope: () => scope,
    events: () => ({
      on: (_event: string, _scope: unknown, listener: (event: unknown) => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    }),
    streams: () => ({
      connect: (
        _grant: unknown,
        handlers: { onFrame: (frame: unknown) => void; onClose: () => void }
      ) => {
        const bytes = encoder.encode(text)
        queueMicrotask(() => {
          handlers.onFrame({ type: 'data', sequence: '0', bytes })
          handlers.onFrame({ type: 'close', code: 'normal' })
        })
        return { open: true, send: () => {}, close: () => {} }
      },
    }),
    execute: async (command: DevCommand) => {
      switch (command.operation) {
        case 'dev.files.stat':
          return text === undefined
            ? refusal('not_found')
            : { ok: true, value: { identity: file.identity() } }
        case 'dev.files.readStream':
          return same((command.body as { expectedIdentity: FileIdentity }).expectedIdentity)
            ? { ok: true, value: { fromSequence: '0' } }
            : refusal('file_changed')
        case 'dev.files.read': {
          if (text === undefined) return refusal('not_found')
          const bytes = encoder.encode(text)
          return {
            ok: true,
            value: {
              entry: { identity: file.identity() },
              offset: '0',
              bytes: bytes.subarray(0, 256 * 1024),
              eof: bytes.byteLength <= 256 * 1024,
              eol: 'lf',
              encoding: file.encoding,
            },
          }
        }
        case 'dev.files.write': {
          const body = command.body as { expectedIdentity: FileIdentity; content: Uint8Array }
          if (!file.holdWrites) return write(body)
          return new Promise((resolve) => held.push(() => resolve(write(body))))
        }
        case 'dev.git.diff':
          return { ok: true, value: { items: file.hunks } }
        default:
          return refusal('capability_unavailable')
      }
    },
  } as never
  return file
}

type Disk = ReturnType<typeof disk>

/** Opens the file in an editor pane of its own. */
async function open(
  file: Disk,
  identity = file.identity(),
  {
    focusPane,
    ...tab
  }: Readonly<{ sessionId?: string; restoreUnsaved?: boolean; focusPane?: boolean }> = {}
) {
  const host = document.createElement('div')
  host.tabIndex = -1
  host.dataset.paneId = 'pane-1'
  document.body.append(host)
  if (focusPane) host.focus()
  let dirty = false
  const dispose = render(
    () => (
      <CodeEditor
        runtime={file.runtime}
        worktree={{ worktreeId: 'worktree-1', generation: 1, rootIdentity }}
        relativePath={file.relativePath}
        identity={identity}
        onDirtyChange={(next) => (dirty = next)}
        {...tab}
      />
    ),
    host
  )
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    dispose()
    host.remove()
  }
  cleanups.push(close)
  await until(() => host.querySelector('.cm-editor') !== null, 'the editor')
  await promisesSettled()
  const view = () => EditorView.findFromDOM(host.querySelector<HTMLElement>('.cm-editor')!)!
  const button = (label: string) =>
    [...host.querySelectorAll('button')].find(
      (candidate) =>
        candidate.getAttribute('aria-label') === label || candidate.textContent.trim() === label
    )
  return {
    view,
    close,
    text: () => (host.querySelector('.cm-editor') ? view().state.doc.toString() : undefined),
    dirty: () => dirty,
    type: async (insert: string) => {
      view().dispatch({ changes: { from: 0, insert } })
      await promisesSettled()
    },
    /** The Save button, which acts exactly as Cmd+S does. */
    save: () => button('Save file')!.click(),
    blur: () => view().contentDOM.dispatchEvent(new FocusEvent('blur')),
    press: (label: string) => button(label)!.click(),
    conflicted: () => button('Overwrite disk copy') !== undefined,
  }
}

const showsPreview = () => document.querySelector('[data-preview-kind]') !== null

test('an empty Markdown file opens ready to type in, and one with text on its preview', async () => {
  await open(disk('# Title\n', 'md'))
  expect(showsPreview()).toBe(true)
  for (const cleanup of cleanups.splice(0)) cleanup()
  await open(disk('', 'md'))
  expect(showsPreview()).toBe(false)
})

test('Overwrite writes over the outside change on the first press', async () => {
  const file = disk('one\n')
  const editor = await open(file)
  await editor.type('mine ')
  file.change('theirs\n')
  editor.save()
  await until(editor.conflicted, 'the conflict')
  expect(file.text()).toBe('theirs\n')
  editor.press('Overwrite disk copy')
  await promisesSettled()
  expect(file.text()).toBe('mine one\n')
  expect(editor.conflicted()).toBe(false)
  expect(editor.dirty()).toBe(false)
})

test('Overwrite brings back a file that was deleted under unsaved edits', async () => {
  const file = disk('one\n')
  const editor = await open(file)
  await editor.type('mine ')
  file.change(undefined)
  editor.save()
  await until(editor.conflicted, 'the conflict')
  editor.press('Overwrite disk copy')
  await promisesSettled()
  expect(file.text()).toBe('mine one\n')
  expect(editor.dirty()).toBe(false)
})

const says = () => document.body.textContent!.includes('deleted on disk')

test('a file deleted on disk says so, is not brought back unasked, and Save puts it back', async () => {
  setEditorPreferences({ ...DEFAULT_EDITOR_PREFERENCES, autosave: 'delay' })
  const file = disk('one\n')
  const editor = await open(file)
  expect(says()).toBe(false)
  file.change(undefined)
  file.push()
  await until(says, 'the note')
  expect(editor.text()).toBe('one')
  await editor.type('mine ')
  editor.press('Save file')
  await until(() => file.text() === 'mine one\n', 'the file')
  await until(() => !says(), 'no note')
  expect(editor.conflicted()).toBe(false)
  expect(editor.dirty()).toBe(false)
})

test('a deleted file that is made again is shown as it is now', async () => {
  const file = disk('one\n')
  const editor = await open(file)
  file.change(undefined)
  file.push()
  await until(() => document.body.textContent!.includes('deleted on disk'), 'the note')
  file.change('again\n')
  file.push()
  await until(() => editor.text() === 'again', 'the new text')
  expect(document.body.textContent).not.toContain('deleted on disk')
})

test('Reload of a file that is gone keeps the unsaved edits', async () => {
  const file = disk('one\n')
  const editor = await open(file)
  await editor.type('mine ')
  file.change(undefined)
  editor.press('Reload file')
  await promisesSettled()
  expect(editor.text()).toBe('mine one')
  expect(editor.dirty()).toBe(true)
})

test('Reload can be undone, which brings the discarded edits back', async () => {
  const file = disk('one\n')
  const editor = await open(file)
  await editor.type('mine ')
  file.change('theirs\n')
  editor.press('Reload file')
  await until(() => editor.text() === 'theirs', 'the file as it is now')
  await promisesSettled()
  expect(editor.dirty()).toBe(false)
  undo(editor.view())
  await promisesSettled()
  expect(editor.text()).toBe('mine one')
  expect(editor.dirty()).toBe(true)
})

test('saving twice in a row is not a conflict, and the second save has the later text', async () => {
  const file = disk('one\n')
  const editor = await open(file)
  file.holdWrites = true
  await editor.type('a')
  editor.save()
  await until(() => file.waiting() === 1, 'the first write')
  await editor.type('b')
  editor.save()
  await promisesSettled()
  file.release()
  await until(() => file.waiting() === 1 || editor.conflicted(), 'the second write')
  file.release()
  await promisesSettled()
  expect(editor.conflicted()).toBe(false)
  expect(file.text()).toBe('baone\n')
  expect(editor.dirty()).toBe(false)
})

test('with two panes on a file, Reload drops the edits in both and shows the disk', async () => {
  const file = disk('one\n')
  const left = await open(file)
  const right = await open(file)
  await left.type('mine ')
  file.change('theirs\n')
  left.press('Reload file')
  await promisesSettled()
  expect([left.text(), right.text()]).toEqual(['theirs', 'theirs'])
  expect([left.dirty(), right.dirty()]).toEqual([false, false])
  await right.type('then ')
  expect(left.text()).toBe('then theirs')
})

test('a pane opened on unsaved edits still refuses to save over an outside change', async () => {
  const file = disk('one\n')
  const left = await open(file)
  await left.type('mine ')
  file.change('theirs\n')
  const right = await open(file)
  expect(right.text()).toBe('mine one')
  expect(right.dirty()).toBe(true)
  right.save()
  await promisesSettled()
  expect(file.text()).toBe('theirs\n')
  expect(right.conflicted()).toBe(true)
})

test('a pane opened on a file that changed since shows the disk in both panes', async () => {
  const file = disk('one\n')
  const left = await open(file)
  file.change('theirs\n')
  const right = await open(file)
  expect([left.text(), right.text()]).toEqual(['theirs', 'theirs'])
  expect([left.dirty(), right.dirty()]).toEqual([false, false])
})

test('an open file with no unsaved edits follows a change on disk', async () => {
  const file = disk('one\n')
  const editor = await open(file)
  file.change('one\ntwo\n')
  file.push()
  await until(() => editor.text() === 'one\ntwo', 'the change')
  await promisesSettled()
  expect(editor.dirty()).toBe(false)
  await editor.type('mine ')
  editor.save()
  await promisesSettled()
  expect(file.text()).toBe('mine one\ntwo\n')
})

test('a change on disk never touches unsaved edits', async () => {
  const file = disk('one\n')
  const editor = await open(file)
  await editor.type('mine ')
  file.change('theirs\n')
  file.push()
  // The push is acted on 150 ms after it.
  await pause(250)
  await promisesSettled()
  expect(editor.text()).toBe('mine one')
  expect(editor.dirty()).toBe(true)
})

test('an edit made while an autosave runs is saved after it', async () => {
  setEditorPreferences({ ...DEFAULT_EDITOR_PREFERENCES, autosave: 'blur' })
  const file = disk('one\n')
  const editor = await open(file)
  file.holdWrites = true
  await editor.type('a')
  editor.blur()
  await until(() => file.waiting() === 1, 'the first write')
  await editor.type('b')
  editor.blur()
  file.release()
  await until(() => file.waiting() === 1, 'the second write')
  file.release()
  await promisesSettled()
  expect(file.text()).toBe('baone\n')
})

test('a large file that changed since it was listed opens as it is now', async () => {
  const file = disk(large('x'))
  const listed = file.identity()
  file.change(large('y'))
  const editor = await open(file, listed)
  expect(editor.text()?.startsWith('yyyy')).toBe(true)
})

test('a file that was small when it was listed and is large now can still be edited', async () => {
  const file = disk('small\n')
  const listed = file.identity()
  file.change(large('z'))
  const editor = await open(file, listed)
  expect(editor.text()?.startsWith('zzzz')).toBe(true)
})

const session = { sessionId: 'session-1' }
const back = { ...session, restoreUnsaved: true }

test('two panes on a file both get their unsaved text back with their session, and stay one text', async () => {
  const file = disk('one\n')
  const opened = file.identity()
  const left = await open(file, opened, session)
  const right = await open(file, opened, session)
  await left.type('mine ')
  left.close()
  right.close()
  // Both load at once, in either order.
  const [first, second] = await Promise.all([open(file, opened, back), open(file, opened, back)])
  expect([first.text(), second.text()]).toEqual(['mine one', 'mine one'])
  expect([first.dirty(), second.dirty()]).toEqual([true, true])
  await second.type('and ')
  expect(first.text()).toBe('and mine one')
  second.save()
  await promisesSettled()
  expect(file.text()).toBe('and mine one\n')
  expect([first.dirty(), second.dirty()]).toEqual([false, false])
})

test('unsaved text coming back shows in a pane that opened the file from disk meanwhile', async () => {
  const file = disk('one\n')
  const opened = file.identity()
  const before = await open(file, opened, session)
  await before.type('mine ')
  before.close()
  const plain = await open(file, opened, session)
  expect(plain.text()).toBe('one')
  const restored = await open(file, opened, back)
  expect([plain.text(), restored.text()]).toEqual(['mine one', 'mine one'])
  expect([plain.dirty(), restored.dirty()]).toEqual([true, true])
})

test('text typed during a save that outlives the tab comes back without a false conflict', async () => {
  const file = disk('one\n')
  const opened = file.identity()
  const before = await open(file, opened, session)
  file.holdWrites = true
  await before.type('a')
  before.save()
  await until(() => file.waiting() === 1, 'the write')
  await before.type('b')
  before.close()
  file.holdWrites = false
  file.release()
  await promisesSettled()
  expect(file.text()).toBe('aone\n')
  const restored = await open(file, opened, back)
  expect(restored.text()).toBe('baone')
  expect(restored.dirty()).toBe(true)
  restored.save()
  await promisesSettled()
  expect(restored.conflicted()).toBe(false)
  expect(file.text()).toBe('baone\n')
})

test('unsaved text comes back when its file was deleted, and keeps its line endings', async () => {
  const file = disk('one\r\ntwo\r\n')
  const opened = file.identity()
  const before = await open(file, opened, session)
  await before.type('mine ')
  before.close()
  file.change(undefined)
  const restored = await open(file, opened, back)
  expect(restored.text()).toBe('mine one\ntwo')
  expect(restored.dirty()).toBe(true)
  restored.save()
  await until(restored.conflicted, 'the conflict')
  restored.press('Overwrite disk copy')
  await promisesSettled()
  expect(file.text()).toBe('mine one\r\ntwo\r\n')
})

test('unsaved text comes back when its file can no longer be edited', async () => {
  const file = disk('one\n')
  const opened = file.identity()
  const before = await open(file, opened, session)
  await before.type('mine ')
  before.close()
  file.encoding = 'binary'
  file.change('\0\0')
  const restored = await open(file, opened, back)
  expect(restored.text()).toBe('mine one')
  restored.save()
  await until(restored.conflicted, 'the conflict')
  expect(file.text()).toBe('\0\0')
})

test('a file kept open takes the keys its pane was given while it loaded', async () => {
  // Recorded, not carried out: happy-dom reports a selection change inside CodeMirror's own update.
  const focused: Element[] = []
  const focus = HTMLElement.prototype.focus
  HTMLElement.prototype.focus = function (this: HTMLElement) {
    if (this.classList.contains('cm-content')) focused.push(this)
    else focus.call(this)
  }
  cleanups.push(() => (HTMLElement.prototype.focus = focus))
  const kept = await open(disk('text\n'), undefined, { focusPane: true })
  expect(focused).toEqual([kept.view().contentDOM])
  // A plain open leaves them where they are.
  ;(document.activeElement as HTMLElement).blur()
  await open(disk('text\n'))
  expect(focused.length).toBe(1)
})

const marks = () => document.querySelectorAll('.cm-git-change').length

test('the change marks go when the change is staged or committed, with or without unsaved edits', async () => {
  const file = disk('one\ntwo\n')
  file.hunks = [{ newStart: 2, newLines: 1, lines: [{ kind: 'add', text: 'two' }] }]
  const editor = await open(file)
  await until(() => marks() === 1, 'the mark of the added line')
  const staged = file.hunks
  file.hunks = []
  // Git's own folder is all a commit in a terminal writes to.
  file.push(['.git'])
  await until(() => marks() === 0, 'no mark once Git has the line')

  await editor.type('mine ')
  expect(marks()).toBe(1)
  file.hunks = staged
  file.push('all')
  await until(() => marks() === 2, 'the marks of the edit and of the line taken back')
  expect(editor.text()).toBe('mine one\ntwo')
  expect(editor.dirty()).toBe(true)
})
