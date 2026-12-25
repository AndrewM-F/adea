// Settings › Workspace › General › People on Pi Roam: draws only what Roam answered, drops it the
// moment access ends, and asks before anything is taken away.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RoamPeopleOps, RoamPlacePeople, RoamPlaceParty } from '@adea-ai/types/roam/people'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { RoamError } = await import('@adea-ai/types/roam/core')
const { RoamPeopleSettings } = await import('../../src/roam/people-settings')
const { failureText, inviteDetail, partyDetail, partyName, stillRunningText } =
  await import('../../src/roam/people-model')
const { fakeRoam, settle } = await import('./roam-people-fake')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const party = (over: Partial<RoamPlaceParty>): RoamPlaceParty => ({
  key: `person/${over.id}`,
  kind: 'person',
  id: 'p',
  name: 'Someone',
  role: 'viewer',
  owner: false,
  here: true,
  inherited: false,
  from: null,
  ...over,
})
const owner = party({ id: 'root', name: 'Root', role: 'admin', owner: true })
const ann = party({ id: 'ann', name: 'Ann' })
const people = (over: Partial<RoamPlacePeople> = {}): RoamPlacePeople => ({
  kind: 'people',
  place: { id: 'alpha', name: 'Alpha', private: false },
  self: 'root',
  role: 'admin',
  parties: [owner, ann],
  share: {
    invites: [],
    candidates: [{ kind: 'group', id: 'crew', name: 'Crew', members: 2 }],
    leaving: [
      { name: 'Ann', role: 'viewer' },
      { name: '', role: 'viewer' },
    ],
  },
  ...over,
})

const STOPPED = { stopped: 1, left: 0, unseen: false }

function show(first: unknown = people(), calls: Parameters<typeof fakeRoam>[0] = {}) {
  const fake = fakeRoam<RoamPeopleOps>(calls, (watch) =>
    watch.handlers.onEvent(watch.op === 'people.watch' ? first : { kind: 'unavailable' })
  )
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <RoamPeopleSettings roam={fake.roam} place="" />, host)
  const send = async (event: unknown) => {
    for (const each of fake.live('people.watch')) each.handlers.onEvent(event)
    await settle()
  }
  return { ...fake, host, send }
}
const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (each) => (each.getAttribute('aria-label') ?? each.textContent?.trim()) === name
  )

test('losing access clears every name at once', async () => {
  const { host, send } = show()
  await settle()
  expect(host.textContent).toContain('Ann')
  await send({ kind: 'unavailable' })
  expect(host.textContent).not.toContain('Ann')
  expect(host.textContent).not.toContain('Crew')
  expect(host.textContent).toContain('You don’t have access to this list')
})

const options = () =>
  [...document.querySelectorAll('[role="option"]:not([hidden])')].map((each) =>
    each.textContent?.trim()
  )

test('the search finds a person by any part of the name, and says when no one matches', async () => {
  const candidates = [
    { kind: 'person', id: 'kim', name: 'Kim' },
    { kind: 'person', id: 'bo', name: 'Bo' },
  ]
  show(people({ share: { invites: [], candidates: candidates as never, leaving: [] } }))
  await settle()
  const type = async (value: string) => {
    const field = document.querySelector<HTMLInputElement>('input[aria-label="Add someone"]')!
    field.value = value
    field.dispatchEvent(new InputEvent('input', { bubbles: true }))
    await settle()
  }
  await type('im')
  expect(options()).toEqual(['Kim'])
  expect(document.body.textContent).not.toContain('No one matches.')
  await type('zed')
  expect(options()).toEqual([])
  expect(document.body.textContent).toContain('No one matches.')
})

test('a failed watch clears the list, and Try again opens a new one', async () => {
  const { host, watches, end } = show()
  await settle()
  end('people.watch', new RoamError('unavailable'))
  await settle()
  expect(host.textContent).not.toContain('Ann')
  expect(host.textContent).toContain('Couldn’t load people')
  button('Try again')!.click()
  await settle()
  expect(watches.filter(({ op }) => op === 'people.watch')).toHaveLength(2)
  expect(host.textContent).toContain('Ann')
})

test('nothing is drawn while Pi Roam is off', async () => {
  const { host, end } = show()
  await settle()
  end('people.watch', new RoamError('off'))
  await settle()
  expect(host.textContent).toBe('')
})

test('someone who may not share gets no control, and a demotion takes them away', async () => {
  const { host, send } = show()
  await settle()
  expect(button('Remove Ann')).toBeTruthy()
  expect(button('Remove Root')).toBeUndefined()
  await send(people({ role: 'viewer', share: null }))
  expect(host.textContent).toContain('Ann')
  expect(button('Remove Ann')).toBeUndefined()
  expect(host.querySelector('[role="switch"], input[type="checkbox"]')).toBeNull()
})

test('removing someone asks first, says their work stops, and is never a granting change', async () => {
  const { made } = show(people(), { 'people.limitRole': () => STOPPED })
  await settle()
  button('Remove Ann')!.click()
  await settle()
  expect(made).toEqual([])
  expect(document.body.textContent).toContain('Work they started here is stopped.')
  button('Remove')!.click()
  await settle()
  expect(made).toEqual([
    {
      op: 'people.limitRole',
      input: { place: '', party: { kind: 'person', id: 'ann' }, role: 'none' },
    },
  ])
})

test('limiting access names who loses it, and only counts who may not be named', async () => {
  const { host, made } = show(people(), { 'people.limitAccess': () => STOPPED })
  await settle()
  host.querySelector<HTMLElement>('[role="switch"], input[type="checkbox"]')!.click()
  await settle()
  expect(document.body.textContent).toContain(
    'These lose access, and work they started here is stopped: Ann, 1 more.'
  )
  expect(made).toEqual([])
  button('Limit access')!.click()
  await settle()
  expect(made).toEqual([{ op: 'people.limitAccess', input: { place: '' } }])
})

test('people, groups and agents read apart, and a hidden place is never named', () => {
  expect(partyDetail(owner, 'root')).toBe('You · Owner')
  expect(partyDetail(party({ kind: 'group', inherited: true }), 'x')).toBe('Group · From above')
  expect(partyDetail(party({ inherited: true, from: { id: 'a', name: 'Home' } }), 'x')).toBe(
    'From Home'
  )
  const agent = party({ kind: 'agent', id: '', name: '' })
  expect([partyName(agent), partyDetail(agent, '')]).toEqual(['An agent', 'Agent'])
})

test('a link says what it gives, and a refusal is never shown as a retry', () => {
  const invite = {
    id: 'i',
    note: '',
    role: 'editor',
    uses: 1,
    used: 0,
    group: { id: 'crew', name: 'Crew' },
    expiresAt: Date.now(),
  } as const
  expect(inviteDetail(invite)).toStartWith('Can edit · Joins Crew · One use · Expires ')
  expect(inviteDetail({ ...invite, used: 1 })).toContain(' · Used · ')
  expect(failureText(new RoamError('refused', 'guests_open'), 'make the link')).toContain('confirm')
  expect(failureText(new RoamError('refused', 'machine_in_chat'), 'x')).toContain('of its own')
  expect(failureText(new RoamError('forbidden', 'this_computer_only'), 'x')).toContain('computer')
  expect(failureText(new RoamError('forbidden', 'own_account_needed'), 'x')).toContain(
    'own provider'
  )
  expect(failureText(new RoamError('refused', 'guests_only_follow'), 'x')).toContain('only follow')
  // The gate answers `forbidden` with a reason: that is not a lost role.
  expect(failureText(new RoamError('forbidden', 'workspace_spend_unavailable'), 'x')).toContain(
    'workspace’s account'
  )
  expect(failureText(new RoamError('forbidden', 'spend_limit_reached'), 'x')).toContain('Raise it')
  expect(failureText(new RoamError('forbidden', 'spend_not_counted'), 'x')).toContain('isn’t known')
  expect(failureText(new RoamError('forbidden'), 'x')).toContain('no longer have access')
  expect(failureText(new RoamError('unavailable'), 'x')).toContain('Check the list')
})

test('invites are pointed to, and links made elsewhere can only be taken back', async () => {
  const { host, send } = show()
  await settle()
  expect(button('Invite')).toBeUndefined()
  expect(host.textContent).toContain('Choose Invite to follow in a conversation’s menu')
  expect(host.textContent).not.toContain('Invite links')
  const link = { id: 'i', note: 'Bo', role: 'viewer', uses: 1, used: 0, group: null, expiresAt: 0 }
  await send(people({ share: { invites: [link as never], candidates: [], leaving: [] } }))
  expect(host.textContent).toContain('Invite links')
  expect(button('Revoke Bo')).toBeTruthy()
  expect(button('Show link')).toBeUndefined()
})

test('work that may outlive a removal is said, and a clean stop stays quiet', () => {
  expect(stillRunningText({ stopped: 2, left: 0, unseen: false })).toBeUndefined()
  expect(stillRunningText({ stopped: 0, left: 1, unseen: false })).toContain('a chat may still')
  expect(stillRunningText({ stopped: 0, left: 0, unseen: true })).toContain('can’t open')
})

test('after a group is made the keyboard is back in the field, not on a button that is off', async () => {
  show(people(), { 'people.makeGroup': () => ({ group: 'g' }) })
  await settle()
  const name = document.querySelector<HTMLInputElement>('[aria-label="Name of the new group"]')!
  const focused: unknown[] = []
  name.addEventListener('focus', () => focused.push(document.activeElement))
  name.value = 'Crew'
  name.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  button('Create')!.focus()
  button('Create')!.click()
  await settle()
  expect(focused).toEqual([name])
})

test('after someone is added the keyboard is back in the search', async () => {
  const { made } = show(people(), { 'people.limitRole': () => STOPPED })
  await settle()
  const search = document.querySelector<HTMLInputElement>('input[aria-label="Add someone"]')!
  search.focus()
  search.value = 'Crew'
  search.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  document.querySelector<HTMLElement>('[role="option"]')!.click()
  await settle()
  button('Add')!.focus()
  button('Add')!.click()
  await settle()
  expect(made.at(-1)?.op).toBe('people.limitRole')
  expect(document.activeElement).toBe(search)
})

test('a control taken away leaves the keyboard on what is still there', async () => {
  const { send } = show()
  await settle()
  const link = { id: 'i', note: 'Bo', role: 'viewer', uses: 1, used: 0, group: null, expiresAt: 0 }
  const share = { invites: [link as never], candidates: [], leaving: [] }
  await send(people({ share }))
  button('Revoke Bo')!.focus()
  await send(people({ share: { ...share, invites: [] } }))
  expect(button('Revoke Bo')).toBeUndefined()
  expect(document.activeElement).not.toBe(document.body)
})
