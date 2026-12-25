import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { RelaySessionPanel } = await import('../../src/relay-session-panel')
const { subscribeRelayAccess } = await import('../../src/machine-selection')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const { promisesSettled, until } = await import('./until')
const button = (label: string) =>
  [...document.querySelectorAll('button')].find((candidate) => candidate.textContent === label)

test('a browser asks its devices, compares codes, and then runs Octy end to end', async () => {
  const keyring = { revision: 2, entries: [] } as never
  let state: 'pending' | 'confirm_primary' | 'approved' = 'pending'
  const asked: string[] = []
  const trusted: unknown[] = []
  const session = {
    identity: async () => ({ keyId: 'k', publicKey: 'p', fingerprint: 'ABCD-EFGH-JKMN-PQRS' }),
    approval: async () =>
      state === 'confirm_primary'
        ? { state, primaryFingerprint: 'WXYZ-0123-4567-89AB', keyring }
        : state === 'approved'
          ? { state, keyring }
          : { state },
    requestApproval: async (label: string) => {
      asked.push(label)
      return {} as never
    },
    trustPrimary: async (value: unknown) => {
      trusted.push(value)
      state = 'approved'
    },
  }
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => <RelaySessionPanel client={{} as never} workspaceId="w" session={async () => session} />,
    root
  )
  await until(() => button('Ask my machines') !== undefined, 'the ask button')
  expect(root.textContent).toContain('ABCD-EFGH-JKMN-PQRS')
  expect(root.textContent).toContain('Approve this browser on another of your machines')
  button('Ask my machines')!.click()
  await until(
    () => root.textContent!.includes('Approve only if the codes match'),
    'the request sent'
  )
  expect(asked).toEqual(['Browser'])

  // A managing device approved: the person compares the workspace code before this browser trusts it.
  state = 'confirm_primary'
  button('Ask again')!.click()
  await until(() => button('The codes match') !== undefined, 'the workspace code')
  expect(root.textContent).toContain('WXYZ-0123-4567-89AB')
  button('The codes match')!.focus()
  button('The codes match')!.click()
  await until(
    () => root.textContent!.includes('This browser can run Octy on your machines.'),
    'the trusted browser'
  )
  // The pressed button is gone: focus is on the state it led to, not back at the top.
  await until(() => document.activeElement?.textContent === 'Approved', 'focus on the state')
  expect(trusted).toEqual([keyring])
})

test('the desktop app hides the section once it approved itself, and keeps it until then', async () => {
  let state: 'pending' | 'approved' = 'approved'
  let reads = 0
  const session = {
    identity: async () => ({ keyId: 'k', publicKey: 'p', fingerprint: 'ABCD-EFGH-JKMN-PQRS' }),
    approval: async () => {
      reads += 1
      return state === 'approved' ? { state, keyring: { entries: [] } as never } : { state }
    },
    requestApproval: async () => ({}) as never,
    trustPrimary: async () => {},
  }
  const mount = () => {
    dispose?.()
    const root = document.createElement('div')
    document.body.append(root)
    dispose = render(
      () => (
        <RelaySessionPanel
          client={{} as never}
          workspaceId="w"
          hideWhenApproved
          session={async () => session}
        />
      ),
      root
    )
    return root
  }
  // This managing desktop approved its own session: there is nothing to ask.
  const approved = mount()
  await until(() => reads === 1, "the session's approval")
  await promisesSettled()
  expect(approved.textContent).toBe('')

  // A fresh or revoked session, or a desktop that does not manage, can still ask.
  state = 'pending'
  const waiting = mount()
  await until(() => waiting.textContent!.includes('This app'), 'the section kept')
  expect(button('Ask my machines')).toBeDefined()
})

test("a member's browser reads as read only, and can ask again once they may run Octy", async () => {
  let role = 'member'
  let scope: 'content' | undefined = 'content'
  const asked: string[] = []
  const session = {
    identity: async () => ({ keyId: 'k', publicKey: 'p', fingerprint: 'ABCD-EFGH-JKMN-PQRS' }),
    approval: async () => ({
      state: 'approved' as const,
      keyring: { entries: [{ senderKeyId: 'k', principalId: 'user:dana', scope }] } as never,
    }),
    requestApproval: async (label: string) => {
      asked.push(label)
      return {} as never
    },
    trustPrimary: async () => {},
  }
  const client = {
    listWorkspaceMembers: async () => ({ members: [{ userId: 'dana', role }] }),
  } as never
  const mount = () => {
    dispose?.()
    const root = document.createElement('div')
    document.body.append(root)
    dispose = render(
      () => <RelaySessionPanel client={client} workspaceId="w" session={async () => session} />,
      root
    )
    return root
  }
  const member = mount()
  await until(() => member.textContent!.includes('Read only'), 'the read-only state')
  expect(member.textContent).not.toContain('This browser can run Octy')
  expect(button('Ask my machines')).toBeUndefined()

  // Promoted: their browser still holds the old entry, so it offers to ask again.
  role = 'admin'
  const opened: string[] = []
  const unsubscribe = subscribeRelayAccess((workspaceId) => opened.push(workspaceId))
  const promoted = mount()
  await until(() => button('Ask my machines') !== undefined, 'the ask button')
  expect(opened).toEqual([])
  scope = undefined
  button('Ask my machines')!.click()
  await until(
    () => promoted.textContent!.includes('This browser can run Octy on your machines.'),
    'the wider approval'
  )
  expect(asked).toEqual(['Browser'])
  // The pages already open connect again, without a reload.
  expect(opened).toEqual(['w'])
  unsubscribe()
})

test("a member's browser may ask again once the workspace takes their own computers", async () => {
  let scope: 'content' | 'own' = 'content'
  let ready = false
  const session = {
    identity: async () => ({ keyId: 'k', publicKey: 'p', fingerprint: 'ABCD-EFGH-JKMN-PQRS' }),
    approval: async () => ({
      state: 'approved' as const,
      keyring: { entries: [{ senderKeyId: 'k', principalId: 'user:dana', scope }] } as never,
    }),
    ownMachines: async () => ready,
    requestApproval: async () => {
      scope = 'own'
      return {} as never
    },
    trustPrimary: async () => {},
  }
  const client = {
    listWorkspaceMembers: async () => ({ members: [{ userId: 'dana', role: 'member' }] }),
  } as never
  const mount = () => {
    dispose?.()
    const root = document.createElement('div')
    document.body.append(root)
    dispose = render(
      () => <RelaySessionPanel client={client} workspaceId="w" session={async () => session} />,
      root
    )
    return root
  }
  const early = mount()
  await until(() => early.textContent!.includes('Read only'), 'the read-only state')
  expect(button('Ask my machines')).toBeUndefined()

  ready = true
  const later = mount()
  await until(() => button('Ask my machines') !== undefined, 'the ask button')
  button('Ask my machines')!.click()
  await until(
    () =>
      later.textContent!.includes('This browser can ask Agents in groups, on your own computers.'),
    'the approval for their own computers'
  )
  // Approved, with nothing wider to ask for.
  expect(later.textContent).toContain('Approved')
  expect(button('Ask again')).toBeUndefined()
})
