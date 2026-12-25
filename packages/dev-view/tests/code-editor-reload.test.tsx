// Reload reads the file as it is now. A file over the inline read limit opens
// through a read grant pinned to an identity, so Reload after an outside write
// (or a save conflict) must pin the live identity, not the one the editor was
// opened at; and closing the editor while it loads mounts no editor behind it.
// The DOM is registered before the components load because Solid's browser build
// decides what it is when it is imported.
import { afterAll, describe, expect, test } from 'bun:test'
import type { DevCommand, DevReply, FileIdentity } from '@adea-ai/types/dev-runtime'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { CodeEditor } = await import('../src/editor/code-editor')
const { promisesSettled, until } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

const scope = { accountId: 'account-1', workspaceId: 'workspace-1', runtimeNodeId: 'node-1' }
const rootIdentity = { device: 'd', inode: 'root', mtimeNs: '1', size: '4096' }
const worktree = { worktreeId: 'worktree-1', generation: 1, rootIdentity }
const encoder = new TextEncoder()

const reply = (command: DevCommand, value: unknown): DevReply =>
  ({
    schemaVersion: 1,
    operation: command.operation,
    requestId: command.requestId,
    ok: true,
    value,
    observedAt: '2026-01-01T00:00:00.000Z',
  }) as DevReply
const refuse = (command: DevCommand): DevReply =>
  ({
    schemaVersion: 1,
    operation: command.operation,
    requestId: command.requestId,
    ok: false,
    error: { code: 'file_changed', message: 'The file changed on disk.' },
    observedAt: '2026-01-01T00:00:00.000Z',
  }) as unknown as DevReply

function fixture(initial: string) {
  let text = initial
  let serial = 1
  const readStreamPins: FileIdentity[] = []
  const writePins: FileIdentity[] = []
  const heldReads: (() => void)[] = []
  let holdReads = false
  const identity = (): FileIdentity => ({
    device: 'd',
    inode: '42',
    mtimeNs: String(1_000 + serial),
    size: String(encoder.encode(text).byteLength),
    contentSha256: serial.toString(16).padStart(64, '0'),
  })
  const runtime = {
    state: () => ({ status: 'ready' }),
    preferenceScope: () => scope,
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
      const body = command.body as { expectedIdentity?: FileIdentity }
      switch (command.operation) {
        case 'dev.files.stat':
          return reply(command, { identity: identity() })
        case 'dev.files.readStream':
          readStreamPins.push(body.expectedIdentity!)
          if (body.expectedIdentity!.mtimeNs !== identity().mtimeNs) return refuse(command)
          return reply(command, { fromSequence: '0' })
        case 'dev.files.write':
          writePins.push(body.expectedIdentity!)
          return refuse(command)
        case 'dev.files.read':
          if (holdReads) await new Promise<void>((answer) => heldReads.push(answer))
          return reply(command, {
            entry: { identity: identity() },
            offset: '0',
            bytes: encoder.encode(text),
            eof: true,
            eol: 'lf',
            encoding: 'utf8',
          })
        default:
          throw new Error(`Unexpected operation ${command.operation}`)
      }
    },
  }
  return {
    runtime: runtime as never,
    identity,
    readStreamPins,
    writePins,
    heldReads,
    holdReads() {
      holdReads = true
    },
    changeOnDisk(next: string) {
      text = next
      serial += 1
    },
  }
}

test('Reload of a large file after an outside write reads the file as it is now', async () => {
  const file = fixture(`${'x'.repeat(300 * 1024)}\n`)
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <CodeEditor
        runtime={file.runtime}
        worktree={worktree}
        relativePath="big.txt"
        identity={file.identity()}
        onClose={() => {}}
      />
    ),
    host
  )
  const content = () => host.querySelector('.cm-content')?.textContent ?? ''
  await until(() => content().startsWith('xxxx'), 'the large file in the editor')
  file.changeOnDisk(`${'y'.repeat(300 * 1024)}\n`)
  host.querySelector<HTMLButtonElement>('button[aria-label="Reload file"]')!.click()
  await until(() => content().startsWith('yyyy'), 'the reloaded file in the editor')
  expect(file.readStreamPins.at(-1)).toEqual(file.identity())
  expect(host.querySelector('[role="status"]')).toBeNull()
  expect(host.querySelector('.cm-content')!.textContent!.startsWith('yyyy')).toBe(true)
  dispose()
  host.remove()
})

/** Opens an editor on a small file in a host of its own. */
function mountSmallFile() {
  const file = fixture('small file\n')
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <CodeEditor
        runtime={file.runtime}
        worktree={worktree}
        relativePath="small.txt"
        identity={file.identity()}
        onClose={() => {}}
      />
    ),
    host
  )
  return { host, dispose, surface: host.querySelector('.dev-editor__surface')! }
}

// The text field had no name, and it keeps Tab for indenting (WCAG 4.1.2 and 2.1.2).
test('the text field is named by its file and says how to leave it', async () => {
  const { host, dispose } = mountSmallFile()
  await until(() => host.querySelector('.cm-content') !== null, 'the open editor mounted')
  const field = host.querySelector('.cm-content')!
  expect(field.getAttribute('aria-label')).toBe('small.txt')
  const hint = document.getElementById(field.getAttribute('aria-describedby') ?? '')
  expect(hint?.textContent).toContain('Press Escape, then Tab')
  dispose()
  host.remove()
})

test('closing the editor while it loads mounts no editor', async () => {
  const closed = mountSmallFile()
  // A second editor opened at the same moment and left open shows when the load has finished.
  const open = mountSmallFile()
  closed.dispose()
  await until(() => open.surface.querySelector('.cm-editor') !== null, 'the open editor mounted')
  await promisesSettled()
  expect(closed.surface.querySelector('.cm-editor')).toBeNull()
  open.dispose()
  closed.host.remove()
  open.host.remove()
})

/** An editor tab as the deck mounts it for a session. */
function mountTab(
  file: ReturnType<typeof fixture>,
  options: Readonly<{ identity: FileIdentity; sessionId?: string; restoreUnsaved?: boolean }>
) {
  const host = document.createElement('div')
  document.body.append(host)
  let dirty = false
  const dispose = render(
    () => (
      <CodeEditor
        runtime={file.runtime}
        worktree={worktree}
        relativePath="kept.txt"
        onDirtyChange={(next) => (dirty = next)}
        {...options}
      />
    ),
    host
  )
  return {
    host,
    text: () => host.querySelector('.cm-content')?.textContent ?? '',
    dirty: () => dirty,
    close() {
      dispose()
      host.remove()
    },
  }
}

test('unsaved text comes back with its session, and a disk change made meanwhile still conflicts', async () => {
  const file = fixture('on disk\n')
  const opened = file.identity()
  const first = mountTab(file, { identity: opened, sessionId: 'session-a' })
  await until(() => first.text() === 'on disk', 'the file in the editor')
  const { EditorView } = await import('@codemirror/view')
  EditorView.findFromDOM(first.host.querySelector<HTMLElement>('.cm-editor')!)!.dispatch({
    changes: { from: 0, insert: 'my edit, ' },
  })
  await until(first.dirty, 'the edit to mark the tab')
  first.close()
  file.changeOnDisk('an agent wrote this\n')

  // Another session in the same checkout reads the file as it is on disk.
  const other = mountTab(file, { identity: file.identity(), sessionId: 'session-b' })
  await until(() => other.text() !== '', 'the file in the other session')
  expect(other.text()).toBe('an agent wrote this')
  expect(other.dirty()).toBe(false)
  other.close()

  const back = mountTab(file, { identity: opened, sessionId: 'session-a', restoreUnsaved: true })
  await until(() => back.text() !== '', 'the file in the first session')
  expect(back.text()).toBe('my edit, on disk')
  expect(back.dirty()).toBe(true)
  back.host.querySelector<HTMLButtonElement>('button[aria-label="Save file"]')!.click()
  await until(() => file.writePins.length === 1, 'the save')
  expect(file.writePins[0]!.mtimeNs).toBe(opened.mtimeNs)
  back.close()
})

test('unsaved text in two panes comes back whichever pane reads the file first', async () => {
  const file = fixture('on disk\n')
  const opened = file.identity()
  const pane = (restoreUnsaved: boolean) =>
    mountTab(file, { identity: opened, sessionId: 'session-two-panes', restoreUnsaved })
  const left = pane(false)
  await until(() => left.text() === 'on disk', 'the file in the left pane')
  const right = pane(false)
  await until(() => right.text() === 'on disk', 'the file in the right pane')
  const { EditorView } = await import('@codemirror/view')
  EditorView.findFromDOM(left.host.querySelector<HTMLElement>('.cm-editor')!)!.dispatch({
    changes: { from: 0, insert: 'my edit, ' },
  })
  await until(() => left.dirty() && right.dirty(), 'the edit in both panes')
  left.close()
  right.close()
  file.changeOnDisk('an agent wrote this\n')

  file.holdReads()
  const leftAgain = pane(true)
  const rightAgain = pane(true)
  await until(() => file.heldReads.length === 2, 'both reads')
  file.heldReads[1]!()
  await until(() => rightAgain.text() !== '', 'the right pane')
  file.heldReads[0]!()
  await until(() => leftAgain.text() !== '', 'the left pane')
  expect([leftAgain.text(), rightAgain.text()]).toEqual(['my edit, on disk', 'my edit, on disk'])
  expect([leftAgain.dirty(), rightAgain.dirty()]).toEqual([true, true])
  // Neither pane may write over what the agent wrote meanwhile without a conflict.
  leftAgain.host.querySelector<HTMLButtonElement>('button[aria-label="Save file"]')!.click()
  await until(() => file.writePins.length === 1, 'the save')
  expect(file.writePins[0]!.mtimeNs).toBe(opened.mtimeNs)
  leftAgain.close()
  rightAgain.close()
})

test('a session shows its own copy of a file another session was editing in the same pane', async () => {
  const { EditorDeck } = await import('../src/editor/editor-deck')
  const { createSignal, flush } = await import('solid-js')
  const file = fixture('on disk\n')
  const key = 'worktree-1\u0000kept.txt'
  const tab = {
    key,
    file: { ...worktree, relativePath: 'kept.txt', identity: file.identity() },
    preview: false,
  }
  const [sessionId, setSessionId] = createSignal('deck-a')
  const dirty: Record<string, boolean> = {}
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <EditorDeck
        runtime={file.runtime}
        sessionId={sessionId()}
        state={{ tabs: [{ ...tab, dirty: dirty[sessionId()] === true }], activeKey: key }}
        onActivate={() => {}}
        onPin={() => {}}
        onClose={() => {}}
        onDirtyChange={(_key, next) => (dirty[sessionId()] = next)}
      />
    ),
    host
  )
  const text = () => host.querySelector('.cm-content')?.textContent ?? ''
  await until(() => text() === 'on disk', 'the file in the first session')
  const { EditorView } = await import('@codemirror/view')
  EditorView.findFromDOM(host.querySelector<HTMLElement>('.cm-editor')!)!.dispatch({
    changes: { from: 0, insert: 'my edit, ' },
  })
  await until(() => dirty['deck-a'] === true, 'the edit')
  setSessionId('deck-b')
  flush()
  await until(() => text() !== '', 'the file in the other session')
  expect(text()).toBe('on disk')
  setSessionId('deck-a')
  flush()
  await until(() => text() !== '', 'the file back in the first session')
  expect(text()).toBe('my edit, on disk')
  dispose()
  host.remove()
})

test('a large file saved since its tab opened still opens when its session comes back', async () => {
  const file = fixture(`${'x'.repeat(300 * 1024)}\n`)
  const opened = file.identity()
  file.changeOnDisk(`${'y'.repeat(300 * 1024)}\n`)
  const tab = mountTab(file, { identity: opened, sessionId: 'session-a' })
  await until(() => tab.text().startsWith('yyyy'), 'the large file in the editor')
  tab.close()
})

const entry = (relativePath: string, kind: string, identity: FileIdentity) => ({
  path: { worktreeId: 'worktree-1', rootIdentity, relativePath },
  kind,
  identity,
  size: identity.size,
  observedAt: '2026-01-01T00:00:00.000Z',
})
const absent = (command: DevCommand) =>
  ({
    ...refuse(command),
    error: { code: 'not_found', message: 'path does not exist' },
  }) as unknown as DevReply

/** A machine holding one file, `path`, which the test can rename or take away. */
function machine(path: string) {
  let at: string | undefined = path
  let revision = 1
  let current: FileIdentity = {
    device: 'd',
    inode: '42',
    birthtimeNs: '7',
    mtimeNs: '100',
    size: '6',
  }
  const runtime = {
    state: () => ({ status: 'ready' }),
    preferenceScope: () => scope,
    peerWorktreeWatch: () => true,
    execute: async (command: DevCommand) => {
      const asked = (command.body as { path?: { relativePath: string } }).path?.relativePath
      switch (command.operation) {
        case 'dev.git.watch':
          return reply(command, {
            worktreeId: 'worktree-1',
            generation: 1,
            watcherId: 'w',
            mode: 'watching',
            revision,
          })
        case 'dev.files.stat':
          return asked === at ? reply(command, { identity: current }) : absent(command)
        case 'dev.files.read':
          if (asked !== at) return absent(command)
          return reply(command, {
            entry: { identity: current },
            offset: '0',
            bytes: encoder.encode('hello\n'),
            eof: true,
            eol: 'lf',
            encoding: 'utf8',
          })
        case 'dev.files.list': {
          const folder = at?.split('/').slice(0, -1).join('/')
          const other = { ...current, inode: '9' }
          if (asked === (folder || '.'))
            return reply(command, {
              items: [entry('other.txt', 'file', other), entry(at!, 'file', current)],
            })
          if (asked === '.')
            return reply(command, {
              items: folder ? [entry(folder, 'directory', other)] : [],
            })
          return absent(command)
        }
        default:
          return absent(command)
      }
    },
  }
  return {
    runtime: runtime as never,
    identity: () => current,
    rename(to: string | undefined, identity = current) {
      at = to
      current = identity
      revision += 1
    },
  }
}

function openFromMachine(path: string) {
  const files = machine(path)
  const moves: string[] = []
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <CodeEditor
        runtime={files.runtime}
        worktree={worktree}
        relativePath={path}
        identity={files.identity()}
        onMoved={(to) => moves.push(to)}
      />
    ),
    host
  )
  return {
    ...files,
    moves,
    host,
    shown: () => until(() => host.querySelector('.cm-content') !== null, 'the open file'),
    close() {
      dispose()
      host.remove()
    },
  }
}

// A paired machine pushes no events: a file renamed there read "deleted on disk".
describe('a file open from a paired machine', () => {
  test('follows a rename made there, of the file or of its folder', async () => {
    const file = openFromMachine('notes/a.txt')
    await file.shown()
    file.rename('notes/b.txt')
    await until(() => file.moves.length > 0, 'the new name')
    expect(file.moves).toEqual(['notes/b.txt'])
    expect(file.host.textContent).not.toContain('deleted on disk')
    file.close()

    const inFolder = openFromMachine('notes/a.txt')
    await inFolder.shown()
    inFolder.rename('papers/a.txt')
    await until(() => inFolder.moves.length > 0, 'the new folder')
    expect(inFolder.moves).toEqual(['papers/a.txt'])
    inFolder.close()
  })

  test('says that a file is deleted when only another file is there', async () => {
    const file = openFromMachine('a.txt')
    await file.shown()
    // The disk gave the inode of the deleted file to a new one.
    file.rename('b.txt', { ...file.identity(), birthtimeNs: '8', mtimeNs: '200' })
    // What the open file was read as is no longer anywhere.
    await until(() => file.host.textContent!.includes('deleted on disk'), 'the deleted file')
    expect(file.moves).toEqual([])
    file.close()
  })
})
