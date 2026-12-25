import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'http://localhost/approvals' })

const actual = await import('../src/lib/remote-approvals')
const router = await import('@tanstack/solid-router')
const approval = (id: string) => ({
  workspaceId: 'wsp_1',
  workspaceName: 'Home',
  channelId: 'chn_1',
  channelTitle: 'Launch',
  dispatchId: 'dsp_1',
  approvalId: id,
  prompt: `Run ${id}`,
  effectDigest: 'sha256:a',
})
const connected = {
  workspaceId: 'wsp_1',
  workspaceName: 'Home',
  isPersonal: true,
  access: 'connected',
}
const list = (...ids: string[]) => ({ approvals: ids.map(approval), workspaces: [connected] })
const loadRemoteApprovals = mock(async (): Promise<unknown> => list('one', 'two'))
void mock.module('../src/lib/remote-approvals', () => ({ ...actual, loadRemoteApprovals }))
void mock.module('@tanstack/solid-router', () => ({
  ...router,
  useRouter: () => ({ history: { location: { state: undefined } } }),
}))
const { render } = await import('@solidjs/web')
const { createComponent, flush } = await import('solid-js')
const { toast, Toaster } = await import('@adea-ai/ui/components/ui/toast')
const { ApprovalsPage } = await import('../src/components/remote/approvals-page')
const { noteNoticeArrived } = await import('../src/lib/push/arrived')
const { RemoteShellContext } = await import('../src/components/remote/shell/remote-shell-context')

const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 5))
  flush()
}
let dispose: (() => void) | undefined
const host = document.createElement('main')
beforeEach(async () => {
  loadRemoteApprovals.mockImplementation(async () => list('one', 'two'))
  document.body.replaceChildren(host)
  dispose = render(
    () => [
      createComponent(Toaster, {}),
      createComponent(RemoteShellContext, {
        value: { setNavBadge: () => undefined, showPage: () => () => undefined } as never,
        get children() {
          return createComponent(ApprovalsPage, {})
        },
      }),
    ],
    host
  )
  await settle()
})
afterEach(() => {
  dispose?.()
  toast.dismiss()
})
afterAll(() => GlobalRegistrator.unregister())

const buttons = (name: string) =>
  [...host.querySelectorAll('button')].filter((entry) => entry.textContent?.trim() === name)
const toasts = () =>
  (document.body.textContent ?? '').split('Couldn’t refresh approvals').length - 1
const readAgain = async () => {
  noteNoticeArrived()
  await settle()
}
const fail = async () => {
  throw new Error('No answer')
}

test('one failed refresh keeps the requests, which take no answer until the next read', async () => {
  expect(buttons('Approve')).toHaveLength(2)
  loadRemoteApprovals.mockImplementation(fail)
  await readAgain()
  expect(host.textContent).toContain('Run one')
  expect(host.textContent).not.toContain("Can't load approvals")
  expect(buttons('Approve')).toHaveLength(0)
  expect(buttons('Deny')).toHaveLength(0)
  expect(toasts()).toBe(1)
  // The next one fails too: still one toast, still the list.
  await readAgain()
  expect(host.textContent).toContain('Run two')
  expect(toasts()).toBe(1)

  // While the list is read again nothing confirms it yet.
  let answer!: (read: unknown) => void
  loadRemoteApprovals.mockImplementation(() => new Promise((resolve) => (answer = resolve)))
  await readAgain()
  expect(buttons('Approve')).toHaveLength(0)
  answer(list('two'))
  await settle()
  expect(host.textContent).not.toContain('Run one')
  expect(buttons('Approve')).toHaveLength(1)
  expect(toasts()).toBe(0)
})

test('nothing waiting is not said from an old read', async () => {
  loadRemoteApprovals.mockImplementation(async () => list())
  await readAgain()
  expect(host.textContent).toContain('All caught up')
  loadRemoteApprovals.mockImplementation(fail)
  await readAgain()
  expect(host.textContent).toContain("Can't load approvals")
  // Nor while it is read again.
  loadRemoteApprovals.mockImplementation(() => new Promise(() => undefined))
  await readAgain()
  expect(host.textContent).not.toContain('All caught up')
})

test('offline and signed out still replace the list', async () => {
  loadRemoteApprovals.mockImplementation(async () => {
    throw new actual.RemoteOfflineError('Offline')
  })
  await readAgain()
  expect(host.textContent).toContain("You're offline")
  expect(host.textContent).not.toContain('Run one')
  // Reading again does not bring the old list back for a moment.
  loadRemoteApprovals.mockImplementation(() => new Promise(() => undefined))
  await readAgain()
  expect(host.textContent).not.toContain('Run one')
  expect(toasts()).toBe(0)
})
