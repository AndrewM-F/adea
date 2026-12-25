// Review notes in the Source Control diff dock (#395), driven through the pane: anchor a note on
// a hunk, keep it across a remount (reload recovery), keep it through a refused send, then send
// one structured follow-up to the session that owns the worktree and clear only what was sent.
// The DOM is registered before the components load because Solid's browser build decides what
// it is when imported.
import { readFileSync } from 'node:fs'
import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevRuntimeService } from '../src/platform'

GlobalRegistrator.register()

// Outcomes are toasts; record their titles instead of mounting a toaster. The mock keeps every
// real export, and the real module goes back once this file is done.
const TOAST_MODULE = '@adea-ai/ui/components/ui/toast'
const realToastModule = { ...(await import('@adea-ai/ui/components/ui/toast')) }
const toasts: string[] = []
let toastId = 0
const shown = (title: string) => {
  toasts.push(title)
  return ++toastId
}
mock.module(TOAST_MODULE, () => ({
  ...realToastModule,
  toast: {
    ...realToastModule.toast,
    show: (options: { title: string }) => shown(options.title),
    error: shown,
    warning: shown,
    info: shown,
    success: shown,
    dismiss: () => undefined,
  },
}))
const toastText = () => toasts.join('\n')

const { render } = await import('@solidjs/web')
const { SourceControlPane } = await import('../src/source-control/source-control-pane')
const { until } = await import('./until')

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const rootIdentity = { mtimeNs: '1', size: '1' }
const path = (relativePath: string) => ({ worktreeId: 'wt-a', rootIdentity, relativePath })
const HUNK = {
  path: path('src/app.ts'),
  oldStart: 10,
  oldLines: 3,
  newStart: 10,
  newLines: 4,
  lines: [
    { kind: 'context', text: 'function main() {' },
    { kind: 'delete', text: '  run(1)' },
    { kind: 'add', text: '  run(2)' },
    { kind: 'add', text: '  log("done")' },
    { kind: 'context', text: '}' },
  ],
}
const SESSION = { id: 's1', title: 'Fix login', generation: 2, state: 'active', worktreeId: 'wt-a' }

type Command = { operation: string; body: Record<string, unknown> }

const ok = (value: unknown) => ({ ok: true, value })

function fakeRuntime(options: { refuseEnqueue?: () => boolean; wholeDiffFails?: boolean } = {}) {
  const calls: Command[] = []
  let queue: { id: string; text: string; bytes: number; state: 'queued' }[] = []
  let version = 1
  const snapshot = () => ({
    schemaVersion: 1,
    runtimeSessionId: 's1',
    generation: 2,
    version,
    delivery: 'ready',
    items: queue,
  })
  const runtime = {
    state: () => ({ status: 'ready' }),
    preferenceScope: () => scope,
    execute: async (command: Command) => {
      calls.push(command)
      const body = command.body
      if (command.operation === 'dev.worktree.list')
        return ok({
          items: [
            {
              id: 'wt-a',
              generation: 1,
              lifecycle: 'ready',
              archived: false,
              rootIdentity,
              headRef: 'refs/heads/feat',
            },
          ],
        })
      if (command.operation === 'dev.git.status')
        return ok({
          worktreeId: 'wt-a',
          headRef: 'feat',
          headSha: 'a'.repeat(40),
          indexSha: 'b'.repeat(40),
          entries: [{ path: path('src/app.ts'), staged: '.', unstaged: 'M', untracked: false }],
        })
      if (command.operation === 'dev.git.history') return ok({ items: [] })
      if (command.operation === 'dev.git.diff' && options.wholeDiffFails && !body.path)
        return {
          ok: false,
          error: { code: 'limit_exceeded', retryable: false, message: 'git output is too large' },
        }
      if (command.operation === 'dev.git.diff')
        return ok({ items: body.mode === 'worktree' ? [HUNK] : [] })
      if (command.operation === 'dev.session.followUps') {
        if (body.action === 'read') return ok(snapshot())
        if (body.action === 'enqueue') {
          if (options.refuseEnqueue?.())
            return {
              ok: false,
              error: {
                code: 'stale_generation',
                retryable: false,
                message: 'The session moved on.',
              },
            }
          queue = [
            ...queue,
            {
              id: body.messageId as string,
              text: body.text as string,
              bytes: new TextEncoder().encode(body.text as string).byteLength,
              state: 'queued',
            },
          ]
          version += 1
          return ok(snapshot())
        }
        if (body.action === 'deliver') {
          const head = queue[0]!
          queue = queue.slice(1)
          version += 1
          return ok({ ...snapshot(), lastDelivery: { messageId: head.id, status: 'accepted' } })
        }
      }
      return { ok: false, error: { code: 'unsupported', message: command.operation } }
    },
  } as unknown as DevRuntimeService
  return { runtime, calls }
}

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  localStorage.clear()
})
afterAll(async () => {
  void mock.module(TOAST_MODULE, () => realToastModule)
  await GlobalRegistrator.unregister()
})

function mount(runtime: DevRuntimeService) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const dispose = render(
    () => <SourceControlPane runtime={runtime} worktreeId="wt-a" reviewSessions={[SESSION]} />,
    container
  )
  disposers.push(dispose)
  return { container, dispose }
}

const button = (root: ParentNode, label: string) =>
  root.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)

const commitField = (root: ParentNode) =>
  root.querySelector<HTMLInputElement>('[aria-label="Commit message"]')
const focusedLabel = () => document.activeElement?.getAttribute('aria-label') ?? ''

async function addNoteOnHunk(container: HTMLElement, text: string) {
  await until(() => container.querySelector('[data-sc-row]') !== null, 'the changed file')
  container.querySelector<HTMLButtonElement>('[data-sc-row]')!.click()
  const noteButton = 'Add a review note on hunk 1 of src/app.ts'
  await until(() => button(container, noteButton) !== null, 'the hunk note button')
  button(container, noteButton)!.click()
  await until(
    () => container.querySelector('[aria-label^="Review note on"]') !== null,
    'the composer'
  )
  // The composer covers the hunk's changed lines: new side 11 to 12, marked in the diff.
  expect(container.querySelector('[data-review-composer]')?.textContent).toContain('Lines 11–12')
  expect(container.querySelectorAll('.dev-sc__diff-line--marked').length).toBe(3)
  const field = container.querySelector<HTMLTextAreaElement>('[aria-label^="Review note on"]')!
  // Typed keys stay in the note: j, k, n and p are diff navigation everywhere else in the diff.
  field.focus()
  for (const key of ['n', 'j', 'k', 'p', 'ArrowDown']) {
    const typed = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
    field.dispatchEvent(typed)
    expect(typed.defaultPrevented).toBe(false)
    expect(document.activeElement).toBe(field)
  }
  field.value = text
  field.dispatchEvent(new Event('input', { bubbles: true }))
  const add = [...container.querySelectorAll('button')].find(
    (entry) => entry.textContent?.trim() === 'Add note'
  )!
  await until(() => !add.disabled, 'Add note to be enabled')
  add.click()
  await until(() => container.querySelector('[aria-label="Pending review"]') !== null, 'the tray')
}

const isDisabled = (element: HTMLButtonElement) =>
  element.disabled || element.getAttribute('aria-disabled') === 'true'

const refusals = () =>
  toasts.filter((title) => title.startsWith('Review not sent to Fix login')).length

const sendButton = (root: ParentNode) =>
  [...root.querySelectorAll('button')].find((entry) => entry.textContent?.trim() === 'Send')

const focused = () => document.activeElement?.getAttribute('aria-label') ?? ''
const press = (key: string) =>
  document.activeElement!.dispatchEvent(
    new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
  )

describe('review notes in the Source Control pane', () => {
  test('a note takes the keyboard as it opens, new or edited', async () => {
    const { container } = mount(fakeRuntime().runtime)
    await addNoteOnHunk(container, 'Name it')
    button(container, 'Edit note on src/app.ts lines 11–12')!.click()
    await until(() => focusedLabel().startsWith('Edit note on'), 'focus in the edited note')
    expect(document.activeElement?.tagName).toBe('TEXTAREA')
    const another = button(container, 'Add a review note on hunk 1 of src/app.ts')!
    another.focus()
    another.click()
    await until(() => focusedLabel().startsWith('Review note on'), 'focus in the new note')
  })

  test('moving the last line of a note being written keeps its text', async () => {
    const { container } = mount(fakeRuntime().runtime)
    await until(() => container.querySelector('[data-sc-row]') !== null, 'the changed file')
    container.querySelector<HTMLButtonElement>('[data-sc-row]')!.click()
    const noteButton = 'Add a review note on hunk 1 of src/app.ts'
    await until(() => button(container, noteButton) !== null, 'the hunk note button')
    button(container, noteButton)!.click()
    const field = () =>
      container.querySelector<HTMLTextAreaElement>('[aria-label^="Review note on"]')
    await until(() => field() !== null, 'the composer')
    field()!.value = 'Name the magic number'
    field()!.dispatchEvent(new Event('input', { bubbles: true }))
    const last = container.querySelector<HTMLInputElement>('[aria-label="Last line"]')!
    last.value = '11'
    last.dispatchEvent(new Event('change', { bubbles: true }))
    await until(() => field()!.getAttribute('aria-label')!.endsWith('line 11'), 'one line')
    expect(field()!.value).toBe('Name the magic number')
  })

  test('a review can be sent while another file has a diff too large to read', async () => {
    const { container } = mount(fakeRuntime({ wholeDiffFails: true }).runtime)
    await addNoteOnHunk(container, 'Name it')
    await until(
      () => container.querySelector('[data-review-state="current"]') !== null,
      'the note to be checked'
    )
  })

  test('a long path in the review list leaves room for Edit and Remove', async () => {
    const { container } = mount(fakeRuntime().runtime)
    await addNoteOnHunk(container, 'Name it')
    const tray = container.querySelector('[aria-label="Pending review"]')!
    const open = tray.querySelector('button[title^="src/app.ts"]')!
    // The path gives way and is cut with an ellipsis; a button does not shrink by default.
    expect(open.classList.contains('shrink-0')).toBe(false)
    expect(open.classList.contains('min-w-0')).toBe(true)
    const css = readFileSync(new URL('../src/files/files-pane.css', import.meta.url), 'utf8')
    expect(css.match(/\.dev-sc__review-note-head \{[^}]*\}/)?.[0]).toContain('flex-wrap: wrap')
  })

  test('a line origin no line has says so', async () => {
    const { container } = mount(fakeRuntime().runtime)
    await until(() => container.querySelector('[data-sc-row]') !== null, 'the changed file')
    container.querySelector<HTMLButtonElement>('[data-sc-row]')!.click()
    const origin = () =>
      container.querySelector<HTMLSelectElement>('select[aria-label="Show lines by origin"]')
    await until(
      () => origin() !== null && button(container, 'Stage hunk 1 of src/app.ts') !== null,
      'the diff'
    )
    expect(container.textContent).not.toContain('No lines of this origin')
    origin()!.value = 'agent'
    origin()!.dispatchEvent(new Event('change', { bubbles: true }))
    await until(
      () => (container.textContent ?? '').includes('No lines of this origin'),
      'the reason'
    )
  })

  test('a note survives a remount, a refused send keeps it, and a send clears only it', async () => {
    let refuse = true
    const { runtime, calls } = fakeRuntime({ refuseEnqueue: () => refuse })
    const first = mount(runtime)
    await addNoteOnHunk(first.container, 'Name the magic number')
    expect(first.container.querySelector('[data-review-note]')?.textContent).toContain(
      'Name the magic number'
    )
    const stored = Object.keys(localStorage).find((key) =>
      key.startsWith('adea.dev-review-notes.v1:')
    )
    expect(stored).toBeDefined()

    // Reload: a new pane on the same worktree finds the draft.
    first.dispose()
    document.body.innerHTML = ''
    const { container } = mount(runtime)
    await until(
      () => (container.textContent ?? '').includes('Name the magic number'),
      'the restored note'
    )
    expect(container.textContent).toContain('To Fix login')

    // A refused send keeps the draft.
    await until(
      () => [...container.querySelectorAll('[data-review-note]')].length > 0,
      'the tray note'
    )
    const openSend = () =>
      [...container.querySelectorAll('button')].find((entry) =>
        entry.textContent?.includes('Send review')
      )!
    await until(() => !isDisabled(openSend()), 'Send review to be enabled')
    openSend().click()
    await until(() => sendButton(document.body) !== undefined, 'the send dialog')
    const preview = document.querySelector('[aria-label="Review message"]')?.textContent ?? ''
    expect(preview).toContain('1. src/app.ts (lines 11–12, new side, working-tree diff)')
    expect(preview).toContain('+  run(2)')
    expect(preview).toContain('Name the magic number')
    sendButton(document.body)!.click()
    await until(() => toastText().includes('Review not sent to Fix login'), 'the refusal')
    expect(container.textContent).toContain('Name the magic number')

    // Accepted: one enqueue to s1 generation 2, one deliver, and the sent note clears.
    refuse = false
    await until(() => !isDisabled(openSend()), 'Send review again')
    openSend().click()
    await until(() => sendButton(document.body) !== undefined, 'the send dialog again')
    sendButton(document.body)!.click()
    await until(() => toastText().includes('Sent 1 note to Fix login.'), 'the sent notice')
    const queueCalls = calls.filter((call) => call.operation === 'dev.session.followUps')
    const enqueues = queueCalls.filter((call) => call.body.action === 'enqueue')
    expect(enqueues.length).toBe(2)
    for (const call of queueCalls) {
      expect(call.body.runtimeSessionId).toBe('s1')
      expect(call.body.expectedGeneration).toBe(2)
    }
    expect(queueCalls.filter((call) => call.body.action === 'deliver').length).toBe(1)
    expect(container.querySelector('[data-review-note]')).toBeNull()
    expect(
      Object.keys(localStorage).some((key) => key.startsWith('adea.dev-review-notes.v1:'))
    ).toBe(false)
  })

  test('a note added in one window keeps the note another window added', async () => {
    const { runtime } = fakeRuntime()
    const first = mount(runtime)
    const second = mount(runtime)
    await addNoteOnHunk(first.container, 'Name the magic number')
    await addNoteOnHunk(second.container, 'Log the result')
    first.dispose()
    second.dispose()
    document.body.innerHTML = ''
    const { container } = mount(runtime)
    await until(() => (container.textContent ?? '').includes('Log the result'), 'the second note')
    expect(container.textContent).toContain('Name the magic number')
  })

  test('a commit message not committed yet is there when the pane opens again', async () => {
    const { runtime } = fakeRuntime()
    const first = mount(runtime)
    await until(() => first.container.querySelector('[data-sc-row]') !== null, 'the changed file')
    const typed = commitField(first.container)!
    typed.value = 'Run twice'
    typed.dispatchEvent(new Event('input', { bubbles: true }))
    first.dispose()
    document.body.innerHTML = ''
    const { container } = mount(runtime)
    await until(() => commitField(container)?.value === 'Run twice', 'the commit message')
  })

  // Omarchy device run (Dec 18): Send review to an idle Pi TUI, then a retry, said nothing at
  // all. The outcome was a notice signal that only toasted a text that changed, so a send that
  // ended as the one before it was silent. Each send now says how it ended.
  test('every send says how it ended, also when it ends as the last one did', async () => {
    const { runtime } = fakeRuntime({ refuseEnqueue: () => true })
    const { container } = mount(runtime)
    await addNoteOnHunk(container, 'Name the magic number')
    const openSend = () =>
      [...container.querySelectorAll('button')].find((entry) =>
        entry.textContent?.includes('Send review')
      )!
    const before = refusals()
    for (const attempt of [1, 2]) {
      await until(() => !isDisabled(openSend()), 'Send review to be enabled')
      openSend().click()
      await until(() => sendButton(document.body) !== undefined, 'the send dialog')
      sendButton(document.body)!.click()
      await until(() => refusals() === before + attempt, `refusal ${attempt}`)
    }
    expect(container.textContent).toContain('Name the magic number')
  })

  test('with two live sessions on the worktree nothing is sent until one is chosen', async () => {
    const { runtime } = fakeRuntime()
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(
      render(
        () => (
          <SourceControlPane
            runtime={runtime}
            worktreeId="wt-a"
            reviewSessions={[SESSION, { ...SESSION, id: 's2', title: 'Refactor' }]}
          />
        ),
        container
      )
    )
    await addNoteOnHunk(container, 'Check this')
    const select = container.querySelector<HTMLSelectElement>(
      '[aria-label="Session to send the review to"]'
    )!
    expect(select).not.toBeNull()
    const send = [...container.querySelectorAll('button')].find((entry) =>
      entry.textContent?.includes('Send review')
    )!
    expect(isDisabled(send)).toBe(true)
    select.value = '2:s2'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await until(() => !isDisabled(send), 'Send review after a choice')
  })

  // Each control below leaves the page as it is used. Focus falling to the page sends a keyboard
  // or screen-reader user back to its top.
  test('focus stays with the note as its composer, editor and buttons come and go', async () => {
    const { runtime } = fakeRuntime()
    const { container } = mount(runtime)
    const noteButton = 'Add a review note on hunk 1 of src/app.ts'
    await addNoteOnHunk(container, 'Name the magic number')
    expect(focused()).toBe(noteButton)

    button(container, noteButton)!.click()
    await until(() => focused().startsWith('Review note on'), 'focus in the composer')
    press('Escape')
    await until(() => focused() === noteButton, 'focus back on the note button')

    const note = container.querySelector('[data-review-note]')!
    note.querySelector<HTMLElement>('[aria-label^="Edit note on"]')!.click()
    await until(() => document.activeElement?.tagName === 'TEXTAREA', 'focus in the note editor')
    press('Escape')
    await until(
      () => document.activeElement?.tagName === 'BUTTON' && focused().startsWith('Edit note on'),
      'focus back on Edit'
    )
    note.querySelector<HTMLElement>('[data-review-remove]')!.click()
    await until(() => container.querySelector('[data-review-note]') === null, 'the note to go')
    expect(focused()).not.toBe('')

    button(container, 'Close diff')!.click()
    await until(() => button(container, 'Close diff') === null, 'the diff to close')
    expect(document.activeElement?.hasAttribute('data-sc-row')).toBe(true)
  })
})
