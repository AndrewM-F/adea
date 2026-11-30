import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { RelaySessionPanel } = await import('../../src/relay-session-panel')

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

test('a browser asks its main machine, compares codes, and then runs Octy end to end', async () => {
  const keyring = { revision: 2 } as never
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
  await until(() => button('Ask my main machine') !== undefined, 'the ask button')
  expect(root.textContent).toContain('ABCD-EFGH-JKMN-PQRS')
  expect(root.textContent).toContain('Approve this browser on your main machine')
  button('Ask my main machine')!.click()
  await until(
    () => root.textContent!.includes('Approve on your main machine if the codes match'),
    'the request sent'
  )
  expect(asked).toEqual(['Browser'])

  // The main machine approved: the person must compare its code before this browser trusts it.
  state = 'confirm_primary'
  button('Ask again')!.click()
  await until(() => button('The codes match') !== undefined, "the main machine's code")
  expect(root.textContent).toContain('WXYZ-0123-4567-89AB')
  button('The codes match')!.click()
  await until(
    () => root.textContent!.includes('This browser can run Octy on your machines.'),
    'the trusted browser'
  )
  expect(trusted).toEqual([keyring])
})

test('the desktop app hides the section once it approved itself, and keeps it until then', async () => {
  let state: 'pending' | 'approved' = 'approved'
  let reads = 0
  const session = {
    identity: async () => ({ keyId: 'k', publicKey: 'p', fingerprint: 'ABCD-EFGH-JKMN-PQRS' }),
    approval: async () => {
      reads += 1
      return state === 'approved' ? { state, keyring: {} as never } : { state }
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
  // The main machine approved this desktop's own session: there is nothing to ask.
  const approved = mount()
  await until(() => reads === 1, "the session's approval")
  await promisesSettled()
  expect(approved.textContent).toBe('')

  // A fresh or revoked session, or a desktop that is not the main machine, can still ask.
  state = 'pending'
  const waiting = mount()
  await until(() => waiting.textContent!.includes('This app'), 'the section kept')
  expect(button('Ask my main machine')).toBeDefined()
})
