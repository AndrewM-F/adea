// What a person typed, and what someone else wrote to the same file, both survive a save. The disk
// here is a compare-and-swap provider like the real one: it refuses a write pinned to an identity
// the file no longer has, so every silent overwrite below is the editor pinning the wrong copy.
import { afterAll, afterEach, expect, test } from 'bun:test'
import type { DevCommand, DevReply, FileIdentity } from '@adea-ai/types/dev-runtime'
import { EditorView } from '@codemirror/view'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { CodeEditor } = await import('../src/editor/code-editor')
const { promisesSettled, until } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

const mounted: (() => void)[] = []
afterEach(() => {
  for (const unmount of mounted.splice(0)) unmount()
})

const scope = { accountId: 'account-1', workspaceId: 'workspace-1', runtimeNodeId: 'node-1' }
const rootIdentity = { device: 'd', inode: 'root', mtimeNs: '1', size: '4096' }
const worktree = { worktreeId: 'worktree-1', generation: 1, rootIdentity }

const answer = (command: DevCommand, result: object): DevReply =>
  ({
    schemaVersion: 1,
    operation: command.operation,
    requestId: command.requestId,
    observedAt: '2026-01-01T00:00:00.000Z',
    ...result,
  }) as unknown as DevReply

/** One file on a machine that can go offline and whose writes can be held open. */
function disk(initial: string) {
  let text = initial
  let serial = 1
  let offline = false
  let gate: Promise<void> | undefined
  const refusals: string[] = []
  let writes = 0
  const identity = (): FileIdentity => ({
    device: 'd',
    inode: '42',
    mtimeNs: String(1_000 + serial),
    size: String(new TextEncoder().encode(text).byteLength),
  })
  const refuse = (command: DevCommand, code: string) => {
    refusals.push(code)
    return answer(command, { ok: false, error: { code, message: code } })
  }
  const runtime = {
    state: () => ({ status: 'ready' }),
    preferenceScope: () => scope,
    execute: async (command: DevCommand) => {
      if (offline) return refuse(command, 'provider_unavailable')
      const body = command.body as { expectedIdentity: FileIdentity; content: Uint8Array }
      switch (command.operation) {
        case 'dev.files.stat':
          return answer(command, { ok: true, value: { identity: identity() } })
        case 'dev.files.read':
          return answer(command, {
            ok: true,
            value: {
              entry: { identity: identity() },
              offset: '0',
              bytes: new TextEncoder().encode(text),
              eof: true,
              eol: 'lf',
              encoding: 'utf8',
            },
          })
        case 'dev.files.write': {
          writes += 1
          const pinned = body.expectedIdentity.mtimeNs
          await gate
          if (pinned !== identity().mtimeNs) return refuse(command, 'file_changed')
          text = new TextDecoder().decode(body.content)
          serial += 1
          return answer(command, { ok: true, value: { entry: { identity: identity() } } })
        }
        default:
          return answer(command, { ok: false, error: { code: 'unsupported', message: '' } })
      }
    },
  }
  return {
    runtime: runtime as never,
    identity,
    refusals,
    text: () => text,
    writes: () => writes,
    writeOutside(next: string) {
      text = next
      serial += 1
    },
    setOffline(next: boolean) {
      offline = next
    },
    holdWrites() {
      const held = Promise.withResolvers<void>()
      gate = held.promise
      return () => {
        gate = undefined
        held.resolve()
      }
    },
  }
}

let files = 0
const newPath = () => `file-${(files += 1)}.txt`

/** One pane with the file open and its editor ready to type in. */
async function openPane(file: ReturnType<typeof disk>, relativePath: string) {
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <CodeEditor
        runtime={file.runtime}
        worktree={worktree}
        relativePath={relativePath}
        identity={file.identity()}
      />
    ),
    host
  )
  mounted.push(() => {
    dispose()
    host.remove()
  })
  const view = () => {
    const content = host.querySelector<HTMLElement>('.cm-content')
    return content ? EditorView.findFromDOM(content) : null
  }
  await until(() => view() !== null, 'the editor')
  const button = (label: string) =>
    [...host.querySelectorAll<HTMLButtonElement>('button')].find(
      (each) => each.getAttribute('aria-label') === label || each.textContent?.trim() === label
    )
  const enabled = (label: string) => {
    const found = button(label)
    return found !== undefined && !found.disabled && found.getAttribute('aria-disabled') !== 'true'
  }
  return {
    text: () => view()?.state.doc.toString(),
    type(added: string) {
      const editor = view()!
      editor.dispatch({ changes: { from: editor.state.doc.length, insert: added } })
    },
    async click(label: string) {
      await until(() => enabled(label), `the ${label} button`)
      button(label)!.click()
    },
    offers: (label: string) => button(label) !== undefined,
    saved: () => button('Save file') !== undefined && !enabled('Save file'),
  }
}

const RELOAD = 'Reload (discard local edits)'
const OVERWRITE = 'Overwrite disk copy'

test('saving again while a save is on its way keeps the newer text and reports no conflict', async () => {
  const file = disk('one\n')
  const pane = await openPane(file, newPath())
  const release = file.holdWrites()
  pane.type(' two')
  await pane.click('Save file')
  await until(() => file.writes() === 1, 'the first write')
  pane.type(' three')
  await pane.click('Save file')
  await promisesSettled()
  release()
  await until(() => pane.saved(), 'both saves')
  expect(file.text()).toBe('one two three\n')
  expect(file.refusals).toEqual([])
  expect(pane.offers(OVERWRITE)).toBe(false)
})

test('an outside write is refused as a conflict, and Overwrite then replaces it', async () => {
  const file = disk('one\n')
  const pane = await openPane(file, newPath())
  pane.type(' mine')
  file.writeOutside('theirs\n')
  await pane.click('Save file')
  await until(() => pane.offers(OVERWRITE), 'the conflict')
  expect(file.text()).toBe('theirs\n')
  await pane.click(OVERWRITE)
  await until(() => pane.saved(), 'the overwrite')
  expect(file.text()).toBe('one mine\n')
})

test('Reload with the file open in two panes shows the disk copy in both', async () => {
  const file = disk('one\n')
  const path = newPath()
  const left = await openPane(file, path)
  const right = await openPane(file, path)
  left.type(' mine')
  expect(right.text()).toBe('one mine')
  file.writeOutside('theirs\n')
  await left.click('Save file')
  await until(() => left.offers(RELOAD), 'the conflict')
  await left.click(RELOAD)
  await until(() => left.text() === 'theirs' && right.text() === 'theirs', 'both panes reloaded')
  await promisesSettled()
  expect(left.saved() && right.saved()).toBe(true)
  left.type(' and mine')
  await left.click('Save file')
  await until(() => left.saved(), 'the save after the reload')
  expect(file.text()).toBe('theirs and mine\n')
})

test('a second pane opened after an outside write cannot save over it unasked', async () => {
  const file = disk('one\n')
  const path = newPath()
  const left = await openPane(file, path)
  left.type(' mine')
  file.writeOutside('theirs\n')
  const right = await openPane(file, path)
  expect(right.text()).toBe('one mine')
  await right.click('Save file')
  await until(() => right.offers(OVERWRITE) || right.saved(), 'the save to be answered')
  expect(file.text()).toBe('theirs\n')
  expect(right.offers(OVERWRITE)).toBe(true)
})

test('Reload while the machine cannot be reached keeps the unsaved text', async () => {
  const file = disk('one\n')
  const pane = await openPane(file, newPath())
  pane.type(' mine')
  file.setOffline(true)
  await pane.click('Reload file')
  await until(() => file.refusals.length === 1, 'the refused read')
  await promisesSettled()
  expect(pane.text()).toBe('one mine')
  file.setOffline(false)
  await pane.click('Save file')
  await until(() => pane.saved(), 'the save once reachable')
  expect(file.text()).toBe('one mine\n')
})
