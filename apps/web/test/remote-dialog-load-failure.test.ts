// Octy's dialogs load when they are first opened. One that cannot (the phone lost its connection)
// closes with a toast, and the next press opens it, without waiting for the page to come back.
import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'http://localhost/agents' })

const TOAST_MODULE = '@adea-ai/ui/components/ui/toast'
const realToastModule = { ...(await import('@adea-ai/ui/components/ui/toast')) }
const toasts: string[] = []
mock.module(TOAST_MODULE, () => ({
  ...realToastModule,
  toast: {
    ...realToastModule.toast,
    error: (title: string) => toasts.push(title),
    dismiss: () => undefined,
  },
}))

let up = false
/** A dialog's module that is there only while `up`. */
const dialog = (name: string) => () => {
  if (!up) throw new TypeError('Failed to fetch dynamically imported module')
  return {
    [name]: (props: { onClose?: () => void }) => {
      const node = document.createElement('div')
      node.dataset['dialog'] = name
      node.addEventListener('click', () => props.onClose?.())
      return node
    },
  }
}
mock.module('@adea-ai/workspace-ui/create-workspace-dialogs', dialog('RenameConversationDialog'))
mock.module('@adea-ai/workspace-ui/prompt-link-review', dialog('PromptLinkReview'))
mock.module('@adea-ai/workspace-ui/workspace-utility-dialogs', dialog('WorkspaceSearchDialog'))
// The conversation is only the place its Search is opened from.
const SURFACE_MODULE = '@adea-ai/workspace-ui/conversation-surface'
const realSurface = { ...(await import('@adea-ai/workspace-ui/conversation-surface')) }
mock.module(SURFACE_MODULE, () => ({
  ...realSurface,
  ConversationSurface: (props: { onOpenSearch: () => void }) => {
    const button = document.createElement('button')
    button.textContent = 'Search'
    button.addEventListener('click', () => props.onOpenSearch())
    return button
  },
}))

const realClient = { ...(await import('../src/lib/remote-client')) }
const answers: Record<string, unknown> = {
  listWorkspaces: [{ id: 'wsp_1', name: 'Personal' }],
  listChannels: [{ id: 'chn_1', title: 'Release', workspaceId: 'wsp_1' }],
}
// Every other read answers with nothing. Paged reads and subscriptions are optional: it has none.
const client = new Proxy(
  {},
  {
    get: (_, name) =>
      /^then$|^on|Page$/.test(String(name)) ? undefined : async () => answers[String(name)] ?? [],
  }
)
mock.module('../src/lib/remote-client', () => ({ ...realClient, remoteClient: () => client }))
const realRelay = { ...(await import('../src/lib/remote-relay')) }
mock.module('../src/lib/remote-relay', () => ({
  ...realRelay,
  connectRemoteWorkspace: async () => 'connected',
}))

const { createComponent, render } = await import('@solidjs/web')
const { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } =
  await import('@tanstack/solid-router')
const { RemoteShell } = await import('../src/components/remote/remote-shell')
const { ConversationPage } = await import('../src/components/remote/conversation-page')
const { ConversationActions } = await import('../src/components/remote/agents/conversation-actions')
const { encodePromptLink } = await import('@adea-ai/types/prompt-link')

const request = spyOn(globalThis, 'fetch').mockImplementation(
  (async () => new Response('{}', { status: 503 })) as unknown as typeof fetch
)
let dispose: (() => void) | undefined
let warn: typeof console.warn
beforeEach(() => {
  up = false
  toasts.length = 0
  warn = console.warn
  console.warn = () => undefined
})
afterEach(() => {
  dispose?.()
  dispose = undefined
  console.warn = warn
  document.body.innerHTML = ''
})
afterAll(async () => {
  request.mockRestore()
  void mock.module(TOAST_MODULE, () => realToastModule)
  await GlobalRegistrator.unregister()
})

async function waitFor(read: () => boolean, message: string) {
  const deadline = Date.now() + 4000
  while (!read()) {
    if (Date.now() > deadline)
      throw new Error(`${message}: ${document.body.textContent?.slice(0, 900)}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function open(page: () => unknown) {
  const root = createRootRoute()
  const route = createRoute({
    getParentRoute: () => root,
    path: '/agents',
    component: () =>
      createComponent(RemoteShell, {
        get children() {
          return page() as never
        },
      }),
    errorComponent: (props: { error: Error }) => `Page crashed ${props.error.stack}`,
  })
  const router = createRouter({
    routeTree: root.addChildren([route]),
    history: createMemoryHistory({ initialEntries: ['/agents'] }),
  })
  await router.load()
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => createComponent(RouterProvider, { router: router as never }), host)
}

const shown = (name: string) => document.querySelector(`[data-dialog="${name}"]`) !== null
const failures = () => toasts.filter((title) => title === 'Couldn’t open that').length
const named = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('button, [role="menuitem"]')].find(
    (one) => (one.getAttribute('aria-label') ?? one.textContent?.trim()) === name
  )

/** Asks for the dialog with no connection, then again with one. */
async function failsThenOpens(name: string, ask: () => Promise<void>) {
  await ask()
  await waitFor(() => failures() === 1, 'the failure was not said')
  expect(document.body.textContent).not.toContain('Page crashed')
  up = true
  await ask()
  await waitFor(() => shown(name), 'the next press did not open it')
  expect(failures()).toBe(1)
}

test('Rename opens on the next press after it could not load', async () => {
  await open(() =>
    createComponent(ConversationActions, {
      conversation: { title: 'Release', savedTitle: 'Release', unread: false } as never,
      current: false,
      pinned: false,
      onTogglePin: () => undefined,
    })
  )
  await waitFor(() => !!named('Options for Release'), 'the row did not show')
  await failsThenOpens('RenameConversationDialog', async () => {
    const trigger = named('Options for Release')!
    trigger.focus()
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    trigger.click()
    await waitFor(() => !!named('Rename'), 'the menu did not open')
    named('Rename')!.click()
  })
})

test('Search in a conversation opens on the next press after it could not load', async () => {
  await open(() => createComponent(ConversationPage, { workspaceId: 'wsp_1', channelId: 'chn_1' }))
  await waitFor(() => !!named('Search'), 'the conversation did not open')
  await failsThenOpens('WorkspaceSearchDialog', async () => named('Search')!.click())
})

test('a prompt link opens when it is followed again after its review could not load', async () => {
  const { payload } = encodePromptLink({ prompt: 'Fix the build' } as never)
  await open(() => 'Agents')
  await failsThenOpens('PromptLinkReview', async () => {
    window.location.hash = `#prompt/v1/${payload}`
    window.dispatchEvent(new Event('hashchange'))
  })
  // Closed is closed: another address with a fragment does not bring it back.
  document.querySelector<HTMLElement>('[data-dialog="PromptLinkReview"]')!.click()
  await waitFor(() => !shown('PromptLinkReview'), 'the review did not close')
  window.dispatchEvent(new Event('hashchange'))
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(shown('PromptLinkReview')).toBe(false)
})
