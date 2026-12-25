// "Add people or agents" on a direct conversation: the group picker in its add mode. A manager drafts
// additions only (the conversation's members stay), and a save sends the whole roster as a selection
// at the version seen and reports what the server now holds. A read-only member cannot add anyone.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { GroupManageDialog } = await import('../../src/group-audience')
const { groupAudienceCopy } = await import('../../src/group-audience-model')

const WORKSPACE = '00000000-0000-4000-8000-000000000001'
const ME = '00000000-0000-4000-8000-0000000000a1'
const PEER = '00000000-0000-4000-8000-0000000000a2'
const LEAD = '00000000-0000-4000-8000-0000000000b1'
const HELPER = '00000000-0000-4000-8000-0000000000b2'

const agent = (id: string, name: string) =>
  ({ id, lifecycleState: 'active', name, workspaceId: WORKSPACE }) as never
const member = (userId: string, displayName: string, role: string) =>
  ({ displayName, role, userId }) as never

const channel = {
  agentId: LEAD,
  createdAt: '2026-11-01T00:00:00.000Z',
  id: '00000000-0000-4000-8000-0000000000c1',
  isPrimaryProjectChannel: false,
  kind: 'direct_agent',
  lifecycleState: 'active',
  participants: [
    { agentId: LEAD, kind: 'agent' },
    { kind: 'user', userId: ME },
  ],
  sortOrder: 0,
  title: 'Launch plan',
  updatedAt: '2026-11-01T00:00:00.000Z',
  version: 2,
  visibility: 'participants',
  workspaceId: WORKSPACE,
} as never

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(() => GlobalRegistrator.unregister())

const { until } = await import('./until')

function mount(
  role: 'admin' | 'member',
  onSave: (request: unknown) => Promise<unknown>,
  peer = 'Pat'
) {
  const saved: unknown[] = []
  dispose = render(
    () => (
      <GroupManageDialog
        audience={{
          agents: [agent(LEAD, 'Octy'), agent(HELPER, 'Helper')],
          currentUserId: ME,
          members: [member(ME, 'Me', role), member(PEER, peer, 'member')],
          workspaceId: WORKSPACE,
          workspaces: [{ id: WORKSPACE, name: 'Acme' } as never],
        }}
        channel={channel}
        mode="add"
        onClose={() => {}}
        onSave={onSave as never}
        onSaved={(value) => saved.push(value)}
        open
      />
    ),
    document.body
  )
  return saved
}

const addButton = () =>
  [...document.querySelectorAll('button')].find((button) => button.textContent === 'Add 1')
const checkboxFor = (key: string) =>
  document.querySelector<HTMLElement>(
    `[data-choice-key="${key}"] [role="checkbox"], [data-choice-key="${key}"] input`
  )

const removeFromPicks = (key: string) =>
  document.querySelector<HTMLButtonElement>(`[data-member-token="${key}"] button`)

const named = (text: string) =>
  [...document.querySelectorAll('button')].find((button) => button.textContent === text)

describe('adding people to a direct conversation', () => {
  test('titles the dialog for adding and offers only people and Agents not already in it', async () => {
    mount('admin', async () => channel)
    await until(() => checkboxFor(`user:${PEER}`) !== null, 'the people to add')
    expect(document.body.textContent).toContain(groupAudienceCopy.addTitle)
    expect(document.body.textContent).toContain(groupAudienceCopy.becomesGroup)
    expect(document.querySelector('[data-group-manage="add"]')).not.toBeNull()
    expect(document.querySelector(`[data-choice-key="user:${PEER}"]`)).not.toBeNull()
    expect(document.querySelector(`[data-choice-key="agent:${HELPER}"]`)).not.toBeNull()
    expect(document.querySelector(`[data-choice-key="agent:${LEAD}"]`)).toBeNull()
    // Current members are listed but cannot be removed from here.
    expect(document.querySelectorAll('[data-roster-state="current"]')).toHaveLength(2)
    expect(document.querySelector('[aria-label^="Options for"]')).toBeNull()
  })

  test('the search ignores accents, so a plain keyboard finds everyone', async () => {
    mount('admin', async () => channel, 'Zoé')
    await until(() => checkboxFor(`user:${PEER}`) !== null, 'the people to add')
    const search = document.querySelector<HTMLInputElement>('[aria-label="Add people or agents"]')!
    search.value = 'ZOE'
    search.dispatchEvent(new InputEvent('input', { bubbles: true }))
    await until(() => checkboxFor(`agent:${HELPER}`) === null, 'the filtered list')
    expect(checkboxFor(`user:${PEER}`)).not.toBeNull()
  })

  test('saves the whole roster as a selection at the version seen and reports the group', async () => {
    const requests: unknown[] = []
    const group = { ...(channel as object), kind: 'group', version: 4 }
    const saved = mount('admin', async (request) => {
      requests.push(request)
      return group
    })
    await until(() => checkboxFor(`user:${PEER}`) !== null, 'the people to add')
    checkboxFor(`user:${PEER}`)!.click()
    await until(() => addButton() !== undefined, 'the Add 1 button')
    addButton()!.click()
    await until(() => saved.length === 1, 'the saved group')
    expect(requests).toEqual([
      {
        expectedVersion: 2,
        selection: {
          agents: [{ agentId: LEAD, workspaceId: WORKSPACE }],
          humans: expect.arrayContaining([ME, PEER]),
        },
      },
    ])
    expect(saved).toEqual([group])
  })

  test('the keyboard keeps its place while people are picked and dropped', async () => {
    mount('admin', async () => channel)
    await until(() => checkboxFor(`user:${PEER}`) !== null, 'the people to add')
    const search = document.querySelector<HTMLInputElement>('input[type="search"]')!
    checkboxFor(`user:${PEER}`)!.click()
    await until(() => removeFromPicks(`user:${PEER}`) !== null, 'the first pick')
    const first = removeFromPicks(`user:${PEER}`)!
    first.focus()
    checkboxFor(`agent:${HELPER}`)!.click()
    await until(() => removeFromPicks(`agent:${HELPER}`) !== null, 'the second pick')
    expect(document.activeElement === first).toBe(true)
    first.click()
    await until(() => removeFromPicks(`user:${PEER}`) === null, 'the pick to go')
    expect(document.activeElement === search).toBe(true)

    // Discarding the rest keeps the focus on the button that did it.
    const cancel = named('Cancel')!
    cancel.focus()
    cancel.click()
    await until(() => named('Done') !== undefined, 'the empty draft')
    expect(document.activeElement === named('Done')).toBe(true)
  })

  test('a member who cannot manage groups sees the conversation read-only', async () => {
    mount('member', async () => channel)
    await until(
      () => document.querySelector('[data-group-readonly]') !== null,
      'the read-only view'
    )
    expect(document.querySelector('[data-member-picker]')).toBeNull()
    expect(document.querySelector('[data-group-readonly]')?.textContent).toContain(
      groupAudienceCopy.manageNeedsAuthority
    )
  })
})
