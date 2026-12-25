// Inviting someone to follow a Pi Roam conversation: who is offered it, what it says they still see,
// and how a link is made, copied again and taken back.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RoamInvite, RoamPeopleOps } from '@adea-ai/types/roam/people'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { RoamError } = await import('@adea-ai/types/roam/core')
const { Toaster } = await import('@adea-ai/ui/components/ui/toast')
const { InviteGuestDialog } = await import('../../src/roam/invite-guest-dialog')
const { RoamSessionMenu } = await import('../../src/roam/session-row-menu')
const { fakeRoam, settle } = await import('./roam-people-fake')

const LINK = 'http://127.0.0.1:4100/invite#made'
const STOPPED = { stopped: 0, left: 0, unseen: false }
let copied: string[] = []
Object.defineProperty(navigator, 'clipboard', {
  configurable: true,
  value: { writeText: async (text: string) => void copied.push(text) },
})

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  copied = []
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const invite = (over: Partial<RoamInvite>): RoamInvite => ({
  id: 'open',
  note: 'Gus',
  role: 'viewer',
  uses: 1,
  used: 0,
  group: { id: 'g', name: 'Chat guests' },
  expiresAt: Date.now(),
  ...over,
})
const people = (invites: readonly RoamInvite[]) => ({
  kind: 'people',
  place: { id: 's1', name: 'Fix it', private: false },
  self: 'root',
  role: 'admin',
  parties: [],
  share: { invites, candidates: [], leaving: [] },
})
const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (each) => (each.getAttribute('aria-label') ?? each.textContent?.trim()) === name
  )
const text = () => document.body.textContent ?? ''

async function show(
  invites: readonly RoamInvite[],
  calls: Parameters<typeof fakeRoam>[0] = {},
  answer: unknown = people(invites)
) {
  const fake = fakeRoam<RoamPeopleOps>(calls, (watch) => watch.handlers.onEvent(answer))
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(
    () => (
      <>
        <InviteGuestDialog
          roam={fake.roam}
          session={{ id: 's1', name: 'Fix it' }}
          onClose={() => {}}
        />
        <Toaster />
      </>
    ),
    host
  )
  await settle()
  return fake
}

test('it says what a guest still sees before there is a link', async () => {
  const { made, watches } = await show([])
  expect(watches.map(({ op, input }) => [op, input])).toEqual([['people.watch', { place: 's1' }]])
  for (const words of [
    'can’t send messages, open files or use terminals',
    'Everything the agent prints from your files',
    'The folder path, the titles of terminals',
    'The agent then reads files for them and runs on your provider keys',
  ])
    expect(text()).toContain(words)
  expect(made).toEqual([])
})

test('a link is made for this conversation, shown, copied, and says where it opens', async () => {
  const { made } = await show([], {
    'people.invite': () => ({ invite: 'new', url: LINK, reach: 'this-computer' }),
  })
  const input = document.querySelector<HTMLInputElement>('input[name="roam-invite-note"]')!
  input.value = ' Gus '
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  button('Create link')!.click()
  await settle()
  expect(made).toEqual([{ op: 'people.invite', input: { place: 's1', note: 'Gus' } }])
  expect(document.querySelector<HTMLInputElement>('input[readonly]')!.value).toBe(LINK)
  expect(text()).toContain('opens on this computer only')
  button('Copy link')!.click()
  await settle()
  expect(copied).toEqual([LINK])
})

test('a refused link says why, and none is shown', async () => {
  await show([], {
    'people.invite': () => {
      throw new RoamError('refused', 'guests_open')
    },
  })
  button('Create link')!.click()
  await settle(50)
  expect(text()).toContain('didn’t confirm that every machine is closed to guests')
  expect(document.querySelector('input[readonly]')).toBeNull()
})

test('an unused link can be copied and revoked, a used one removes its guest, both asked first', async () => {
  const { made } = await show([invite({}), invite({ id: 'used', note: 'Hal', used: 1 })], {
    'people.inviteLink': () => ({ url: LINK, reach: 'this-computer' }),
    'people.revokeInvite': () => STOPPED,
  })
  expect(button('Copy Hal')).toBeUndefined()
  button('Copy Gus')!.click()
  await settle()
  expect(copied).toEqual([LINK])
  made.length = 0
  for (const [name, action, id, removePeople] of [
    ['Revoke Gus', 'Revoke', 'open', false],
    ['Remove Hal', 'Remove', 'used', true],
  ] as const) {
    button(name)!.click()
    await settle()
    expect(made).toEqual([])
    button(action)!.click()
    await settle()
    expect(made.splice(0)).toEqual([
      { op: 'people.revokeInvite', input: { place: 's1', invite: id, removePeople } },
    ])
  }
})

test('without the right to share there is nothing to create', async () => {
  const { made } = await show([], {}, { ...people([]), role: 'viewer', share: null })
  expect(button('Create link')!.disabled).toBe(true)
  expect(made).toEqual([])
})

test('only an admin of the conversation is offered it', async () => {
  for (const [role, offered] of [
    ['admin', true],
    ['editor', false],
  ] as const) {
    const { roam } = fakeRoam<never>({})
    const host = document.createElement('div')
    document.body.append(host)
    const end = render(
      () => (
        <RoamSessionMenu
          roam={roam as never}
          session={{ id: 's1', name: 'Fix it', role } as never}
          onHidden={() => {}}
        />
      ),
      host
    )
    await settle()
    const trigger = button('Conversation options for Fix it')!
    trigger.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' })
    )
    trigger.click()
    await settle(50)
    expect(text()).toContain('Rename')
    expect(text().includes('Invite to follow')).toBe(offered)
    end()
    document.body.innerHTML = ''
  }
})
