// Share on a project while nobody is signed in: sharing is with the people of an ADEA account.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { Toaster } = await import('@adea-ai/ui/components/ui/toast')
const { createProjectShare, ProjectShareHost } = await import('../../src/project-share')
const { until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const project = { id: 'p1', name: 'Launch', visibility: 'workspace' } as never
const signInButton = () =>
  [...document.querySelectorAll('button')].find((each) => each.textContent === 'Sign in')

function mount(onSignIn?: () => void) {
  const share = createProjectShare()
  const client = {
    listWorkspaceMembers: async () => ({ members: [] }),
    listProjectMembers: async () => ({ members: [] }),
  } as never
  dispose = render(
    () => (
      <QueryClientProvider client={new QueryClient()}>
        <Toaster position="bottom-right" />
        <ProjectShareHost
          context={{ client, workspaceId: 'w' }}
          {...(onSignIn ? { onSignIn } : {})}
          share={share}
        />
      </QueryClientProvider>
    ),
    document.body
  )
  share.open(project)
  return share
}

test('signed out, Share says it needs an account and offers the sign-in', async () => {
  let signIns = 0
  const share = mount(() => void (signIns += 1))
  await until(() => signInButton() !== undefined, 'the sign-in offer')
  expect(document.body.textContent).toContain('Sharing a project needs an ADEA account.')
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  signInButton()!.click()
  expect(signIns).toBe(1)
  expect(share.project()).toBeNull()
})

test('signed in, Share opens the dialog', async () => {
  mount()
  await until(() => document.querySelector('[role="dialog"]') !== null, 'the dialog')
  expect(document.body.textContent).toContain('Share Launch')
})
