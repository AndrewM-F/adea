// Reload reads the file as it is now. A file over the inline read limit opens
// through a read grant pinned to an identity, so Reload after an outside write
// (or a save conflict) must pin the live identity, not the one the editor was
// opened at; and closing the editor while it loads mounts no editor behind it.
// The DOM is registered before the components load because Solid's browser build
// decides what it is when it is imported.
import { afterAll, expect, test } from 'bun:test'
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
        case 'dev.files.read':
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
