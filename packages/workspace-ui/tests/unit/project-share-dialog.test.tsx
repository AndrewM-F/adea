// Sharing a project from the keyboard: every change disables the control that made it, or removes
// its row, and focus must not fall to the top of the dialog for it. The client is a fake that
// holds the lists in memory.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'https://adea.test/' })

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { ProjectShareDialog } = await import('../../src/project-share-dialog')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const workspaceMembers = [
  { userId: 'u-owner', displayName: 'Olga', role: 'owner' },
  { userId: 'u-ada', displayName: 'Ada', role: 'member' },
  { userId: 'u-ben', displayName: 'Ben', role: 'member' },
]

// The browser drops focus from a control as it is disabled or removed; happy-dom leaves it, so the
// fake drops it as each request starts.
const request = <T,>(change: () => T) => {
  ;(document.activeElement as HTMLElement | null)?.blur()
  return Promise.resolve(change())
}

async function mount() {
  let members = [
    { userId: 'u-ada', displayName: 'Ada', role: 'editor' },
    { userId: 'u-ben', displayName: 'Ben', role: 'editor' },
  ]
  const client = {
    listWorkspaceMembers: async () => ({ members: workspaceMembers }),
    listProjectMembers: async () => ({ members }),
    listWorkspaceInvitations: async () => ({ invitations: [] }),
    setProjectMember: (_w: string, _p: string, userId: string, role: string) =>
      request(() => {
        members = members.map((member) =>
          member.userId === userId ? { ...member, role } : { ...member }
        )
      }),
    removeProjectMember: (_w: string, _p: string, userId: string) =>
      request(() => {
        members = members.filter((member) => member.userId !== userId)
      }),
    createWorkspaceInvitation: () => request(() => ({ acceptPath: '/invite/token' })),
  } as never
  const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  dispose = render(
    () => (
      <QueryClientProvider client={queries}>
        <ProjectShareDialog
          open
          client={client}
          currentUserId="u-owner"
          onClose={() => undefined}
          project={{ id: 'p1', name: 'adea', visibility: 'members' } as never}
          workspaceId="w1"
        />
      </QueryClientProvider>
    ),
    document.body
  )
  await waitFor(() => named('Remove Ben') !== undefined)
}

const named = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('button')].find(
    (candidate) => (candidate.getAttribute('aria-label') ?? candidate.textContent?.trim()) === name
  )

async function waitFor(check: () => boolean) {
  const deadline = Date.now() + 5_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error('never happened')
    await new Promise((resolve) => setTimeout(resolve, 5))
    flush()
  }
}

function press(control: HTMLElement) {
  control.focus()
  control.click()
}

test('a changed role keeps focus on the choice that was made', async () => {
  await mount()
  const role = document.querySelector('[aria-label="Role for Ada"]')!
  const viewer = [...role.querySelectorAll<HTMLElement>('button')].find(
    (choice) => choice.textContent?.trim() === 'Can view'
  )!
  press(viewer)
  await waitFor(() => viewer.getAttribute('aria-pressed') === 'true')
  await waitFor(() => document.activeElement === viewer)
})

test('removing a member moves focus to the heading of the list', async () => {
  await mount()
  press(named('Remove Ada')!)
  await waitFor(() => named('Remove Ada') === undefined)
  await waitFor(() => document.activeElement?.id === 'project-share-members')
})

test('a new invitation link takes focus, since it is shown once', async () => {
  await mount()
  const email = document.querySelector<HTMLInputElement>('input[type="email"]')!
  email.value = 'sam@example.test'
  email.dispatchEvent(new Event('input', { bubbles: true }))
  flush()
  press(named('Create link')!)
  await waitFor(() => document.activeElement?.id === 'project-share-invite-link')
  expect((document.activeElement as HTMLInputElement).value).toBe('https://adea.test/invite/token')
})
