import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const { render } = await import('@solidjs/web')
const { createComponent, createEffect } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { useViewerOwnsWorkspace } = await import('../src/lib/workspace-owner')

// adea#448: ownership was read only while the Tasks panel was open, so with it closed Home and the
// notifications showed the owner none of the approvals Octy waited on.
function owner(input: { role: string; userId?: string; servedHere?: boolean; refused?: boolean }) {
  const reads: string[] = []
  const client = {
    listWorkspaceMembers: async (workspaceId: string) => {
      reads.push(workspaceId)
      if (input.refused) throw new Error('offline')
      return { members: [{ userId: 'u1', role: input.role }] }
    },
  }
  let owns = false
  let unread = false
  const Viewer = () => {
    const viewerOwns = useViewerOwnsWorkspace({
      client: client as never,
      workspaceId: () => 'w1',
      userId: () => input.userId ?? 'u1',
      servedHere: () => input.servedHere === true,
    })
    createEffect(viewerOwns, (value) => {
      owns = value
    })
    createEffect(viewerOwns.unread, (value) => {
      unread = value
    })
    return null
  }
  const dispose = render(
    () =>
      createComponent(QueryClientProvider, {
        client: new QueryClient({ defaultOptions: { queries: { retry: false } } }),
        get children() {
          return createComponent(Viewer, {})
        },
      }),
    document.body
  )
  return { owns: () => owns, unread: () => unread, reads, dispose }
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

test.each([
  ['the owner', { role: 'owner' }, true],
  ['a member', { role: 'member' }, false],
  ['another account', { role: 'owner', userId: 'u2' }, false],
])('%s is told apart from the member list alone', async (_name, input, expected) => {
  const viewer = owner(input)
  // Not known yet is not the owner.
  expect(viewer.owns()).toBe(false)
  await settle()
  expect(viewer.owns()).toBe(expected)
  expect(viewer.reads).toEqual(['w1'])
  viewer.dispose()
})

test('the person of a workspace this machine serves owns it, with nothing asked of Adea', async () => {
  const viewer = owner({ role: 'member', servedHere: true })
  await settle()
  expect(viewer.owns()).toBe(true)
  expect(viewer.reads).toEqual([])
  viewer.dispose()
})

test('who the owner is stays unknown, not "nobody", while the member list cannot be read', async () => {
  const refused = owner({ role: 'owner', refused: true })
  await settle()
  expect(refused.owns()).toBe(false)
  expect(refused.unread()).toBe(true)
  refused.dispose()
  const member = owner({ role: 'member' })
  await settle()
  expect(member.unread()).toBe(false)
  member.dispose()
})
