// Settings › Archived sessions over a fake runtime: groups by project, the search and project
// filter narrow the list, Unarchive and Delete call the runtime, and each Delete all asks first.
import { afterAll, afterEach, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { DevCommand, Scope } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const toasts: string[] = []
const shown = (title: string) => {
  toasts.push(title)
  return toasts.length
}
mock.module('@adea-ai/ui/components/ui/toast', () => ({
  toast: { error: shown, warning: shown, info: shown, success: shown, dismiss: () => undefined },
}))

const { render } = await import('solid-js/web')
const { ArchivedSessionsSettings } = await import('../../src/archived-sessions-settings')

afterAll(() => GlobalRegistrator.unregister())

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

const row = (id: string, projectId: string, displayName: string, archivedAt: string) => ({
  id,
  scope,
  projectId,
  worktreeId: `w-${id}`,
  displayName,
  archived: true,
  archivedAt,
  generation: 1,
})

function fakeRuntime() {
  const rows = [
    row('s1', 'p-adea', 'Fix toasts', '2026-11-10T10:00:00Z'),
    row('s2', 'p-adea', 'Sidebar split', '2026-11-12T10:00:00Z'),
    row('s3', 'p-cloud', 'Relay pin', '2026-11-11T10:00:00Z'),
  ]
  const commands: DevCommand[] = []
  const runtime = {
    state: () => ({ status: 'ready' }),
    preferenceScope: () => scope,
    capabilitySnapshot: async () => ({}),
    projection: async () => ({ projects: [{ id: 'p-cloud', localName: 'adea-cloud' }] }),
    execute: async (command: DevCommand) => {
      commands.push(command)
      const body = command.body as { runtimeSessionId?: string }
      const found = rows.find((entry) => entry.id === body.runtimeSessionId)
      switch (command.operation) {
        case 'dev.session.list':
          return { ok: true, value: { items: [...rows] } }
        case 'dev.session.get':
          return { ok: true, value: found }
        case 'dev.session.unarchive':
          rows.splice(rows.indexOf(found!), 1)
          return {
            ok: true,
            value: {
              runtimeSessionId: found!.id,
              worktreeId: found!.worktreeId,
              generation: 1,
              state: 'restored',
              scope,
            },
          }
        case 'dev.session.delete':
          rows.splice(rows.indexOf(found!), 1)
          return { ok: true, value: { ...found, version: 2 } }
        case 'dev.worktree.list':
          return {
            ok: true,
            value: {
              items: [
                { id: 'w-s1', branchRef: 'refs/heads/fix/toasts' },
                { id: 'w-s3', headRef: 'relay-pin' },
              ],
            },
          }
        default:
          throw new Error(command.operation)
      }
    },
  }
  return { runtime, commands, rows }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 30))
const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

function mount(runtime: unknown) {
  const host = document.createElement('div')
  document.body.append(host)
  disposers.push(
    render(
      () => (
        <ArchivedSessionsSettings
          runtime={runtime as never}
          projectNames={new Map([['p-adea', 'adea']])}
        />
      ),
      host
    )
  )
  return host
}

const groupTitles = (host: HTMLElement) =>
  [...host.querySelectorAll('[data-archived-project] h2')].map((node) => node.textContent)
const sessionIds = (host: HTMLElement) =>
  [...host.querySelectorAll<HTMLElement>('[data-archived-session]')].map(
    (node) => node.dataset.archivedSession
  )
const button = (root: ParentNode, label: string) =>
  [...root.querySelectorAll<HTMLButtonElement>('button')].find(
    (node) => node.getAttribute('aria-label') === label || node.textContent?.trim() === label
  )

test('groups by project, newest first, and the search narrows the list', async () => {
  const { runtime } = fakeRuntime()
  const host = mount(runtime)
  await settle()
  expect(groupTitles(host)).toEqual(['adea', 'adea-cloud'])
  expect(sessionIds(host)).toEqual(['s2', 's1', 's3'])
  const search = host.querySelector<HTMLInputElement>('input[type="search"]')!
  search.value = 'relay'
  search.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  expect(sessionIds(host)).toEqual(['s3'])
  search.value = 'nothing like it'
  search.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  expect(host.textContent).toContain('No matches.')
})

test('each row names its branch and how it ended, and the search finds a branch', async () => {
  const { runtime, rows } = fakeRuntime()
  ;(rows[0] as { lifecycle?: string }).lifecycle = 'failed'
  const host = mount(runtime)
  await settle()
  const detail = (id: string) =>
    host
      .querySelector(`[data-archived-session="${id}"] [data-archived-session-detail]`)
      ?.textContent?.trim()
  expect(detail('s1')).toBe('fix/toastsFailed')
  expect(detail('s3')).toBe('relay-pin')
  expect(detail('s2')).toBe('')
  const search = host.querySelector<HTMLInputElement>('input[type="search"]')!
  search.value = 'fix/'
  search.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  expect(sessionIds(host)).toEqual(['s1'])
})

test('Unarchive restores a session and Delete asks before removing it', async () => {
  const { runtime, commands } = fakeRuntime()
  const host = mount(runtime)
  await settle()
  const first = host.querySelector('[data-archived-session="s2"]')!
  button(first, 'Unarchive')!.click()
  await settle()
  expect(commands.some((command) => command.operation === 'dev.session.unarchive')).toBe(true)
  expect(sessionIds(host)).toEqual(['s1', 's3'])

  button(host.querySelector('[data-archived-session="s1"]')!, 'Delete')!.click()
  await settle()
  expect(document.body.textContent).toContain('Delete Fix toasts?')
  expect(commands.some((command) => command.operation === 'dev.session.delete')).toBe(false)
  button(document.querySelector('[role="alertdialog"]')!, 'Delete')!.click()
  await settle()
  expect(commands.filter((command) => command.operation === 'dev.session.delete')).toHaveLength(1)
  expect(sessionIds(host)).toEqual(['s3'])
})

test('a project Delete all removes only that group; the top Delete all clears the rest', async () => {
  const { runtime, rows } = fakeRuntime()
  const host = mount(runtime)
  await settle()
  const adea = host.querySelector('[data-archived-project="p-adea"]')!
  button(adea, 'Delete all')!.click()
  await settle()
  expect(document.body.textContent).toContain('Delete 2 archived sessions in adea?')
  button(document.querySelector('[role="alertdialog"]')!, 'Delete')!.click()
  await settle()
  expect(groupTitles(host)).toEqual(['adea-cloud'])

  const top = host.querySelector('[data-slot="settings-section"]')!
  button(top, 'Delete all')!.click()
  await settle()
  expect(document.body.textContent).toContain('Delete 1 archived session?')
  button(document.querySelector('[role="alertdialog"]')!, 'Delete')!.click()
  await settle()
  expect(rows).toEqual([])
  expect(host.textContent).toContain('No archived sessions.')
})

test('a session that was never renamed reads as the sidebar names it', async () => {
  const { runtime, rows } = fakeRuntime()
  ;(rows[2] as { displayName?: string }).displayName = undefined
  const host = document.createElement('div')
  document.body.append(host)
  disposers.push(
    render(
      () => (
        <ArchivedSessionsSettings runtime={runtime as never} sessionTitle={(id) => `Named ${id}`} />
      ),
      host
    )
  )
  await settle()
  expect(host.querySelector('[data-archived-session="s3"]')?.textContent).toContain('Named s3')
})

test('the web, with no runtime, says where archived sessions live', async () => {
  const host = mount(undefined)
  await settle()
  expect(host.textContent).toContain('Archived sessions live in the desktop app.')
})
