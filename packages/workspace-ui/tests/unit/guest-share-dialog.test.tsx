// Guest links (adea#409): the owner's window seals only the messages they chose, keeps the key on
// this device, and a guest's suggestion becomes a draft only when the owner uses it.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { GuestShareDialog } = await import('../../src/guest-share-dialog')
const { guestShareKeys, guestSnapshot, shareableMessages } =
  await import('../../src/guest-share-model')
const { openGuestText, parseGuestLinkHash, sealGuestText } =
  await import('@adea-ai/api-client/guest-shares')
const { ApiClientError } = await import('@adea-ai/api-client')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
  localStorage.clear()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 10; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}
const buttonNamed = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent?.trim() === name
  )

const message = (
  id: string,
  sender: { kind: 'user'; userId: string } | { kind: 'agent'; agentId: string },
  bodyText: string
) =>
  ({
    id,
    sender,
    bodyText,
    artifactIds: [],
    channelId: 'c',
    createdAt: '2026-12-15T09:00:00.000Z',
    deleted: false,
    mentions: [],
    sequence: Number(id.slice(1)),
    updatedAt: '2026-12-15T09:00:00.000Z',
    version: 1,
    workspaceId: 'w',
  }) as const

const agents = new Map([['a1', { id: 'a1', name: 'Builder' }]]) as never
const messages = [
  message('m1', { kind: 'user', userId: 'me' }, 'Can you look at the login bug?'),
  message('m2', { kind: 'agent', agentId: 'a1' }, 'Found it: the cookie path is wrong.'),
  message('m3', { kind: 'user', userId: 'teammate' }, 'Nice.'),
  message('m4', { kind: 'user', userId: 'me' }, '   '),
]

test('labels messages the way a guest sees them and drops ones with no text', () => {
  const shown = shareableMessages(messages, agents, 'me', 'Sam')
  expect(shown.map(({ author, role }) => [author, role])).toEqual([
    ['Sam', 'person'],
    ['Builder', 'agent'],
    ['Teammate', 'person'],
  ])
  const snapshot = guestSnapshot('Login bug', 'Sam', shown.slice(1, 2))
  // Display text only: no message, workspace or channel ids.
  expect(JSON.stringify(snapshot)).not.toContain('m2')
  expect(JSON.stringify(snapshot)).not.toContain('"w"')
})

test('the key stays on this device and only live shares keep theirs', () => {
  const keys = guestShareKeys(localStorage)
  keys.set('s1', 'k1')
  keys.set('s2', 'k2')
  keys.keepOnly(['s2'])
  expect(keys.get('s1')).toBeUndefined()
  expect(keys.get('s2')).toBe('k2')
})

test('seals the chosen messages, shows the link once, and keeps the key here', async () => {
  const requests: { path: string; init: RequestInit }[] = []
  const made: unknown[] = []
  const client = {
    async relayJson<T>(path: string, init: RequestInit): Promise<T> {
      requests.push({ path, init })
      if (init.method === 'POST') {
        const share = {
          id: '00000000-0000-4000-8000-000000000001',
          allowFeedback: true,
          expiresAt: '2026-12-16T09:00:00.000Z',
          revokedAt: null,
          firstOpenedAt: null,
          lastOpenedAt: null,
          openCount: 0,
          bound: false,
          createdAt: '2026-12-15T09:00:00.000Z',
        }
        made.push(share)
        return { share, token: 'T'.repeat(43) } as T
      }
      return { shares: made } as T
    },
  }
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <GuestShareDialog
        client={client}
        workspaceId="00000000-0000-4000-8000-00000000000a"
        channelId="00000000-0000-4000-8000-00000000000b"
        title="Login bug"
        messages={messages}
        agents={agents}
        currentUserId="me"
        linkOrigin="https://adea.example"
        onUseSuggestion={() => undefined}
        onClose={() => undefined}
      />
    ),
    root
  )
  await settle()
  expect(document.body.textContent).toContain('No guest links yet')
  buttonNamed('New guest link')!.click()
  await settle()
  expect(buttonNamed('Make link')!.disabled).toBe(true)
  const name = document.querySelector<HTMLInputElement>('input[name="guest-share-shared-by"]')!
  name.value = 'Sam'
  name.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  expect(document.querySelector('[data-guest-share-preview]')?.textContent).toContain(
    'Found it: the cookie path is wrong.'
  )
  buttonNamed('Make link')!.click()
  await settle()
  const created = requests.find(({ init }) => init.method === 'POST')!
  const body = JSON.parse(String(created.init.body)) as { sealed: string; lifetime: string }
  expect(Object.keys(body).toSorted()).toEqual(['allowFeedback', 'lifetime', 'sealed'])
  expect(body.lifetime).toBe('24h')
  // The relay gets ciphertext: no message text leaves in the clear.
  expect(String(created.init.body)).not.toContain('cookie')
  const link = document.querySelector<HTMLInputElement>('input[aria-label="Guest link"]')!.value
  expect(link.startsWith('https://adea.example/guest#')).toBe(true)
  const parsed = parseGuestLinkHash(link.slice(link.indexOf('#')))!
  expect(guestShareKeys(localStorage).get(parsed.shareId)).toBe(parsed.key)
  const snapshot = JSON.parse(await openGuestText(parsed.key, 'snapshot', body.sealed))
  expect(snapshot.sharedBy).toBe('Sam')
  expect(snapshot.messages.map((item: { author: string }) => item.author)).toEqual([
    'Sam',
    'Builder',
    'Teammate',
  ])
})

test('a suggestion becomes a draft only when the owner uses it', async () => {
  const shareId = '00000000-0000-4000-8000-000000000002'
  const key = 'K'.repeat(43)
  guestShareKeys(localStorage).set(shareId, key)
  const sealed = await sealGuestText(key, 'feedback', 'Ship the smaller fix.')
  const decisions: string[] = []
  const drafts: string[] = []
  const client = {
    async relayJson<T>(path: string, init: RequestInit): Promise<T> {
      if (path.endsWith('/feedback'))
        return { feedback: [{ id: 'f1', sealed, createdAt: '2026-12-15T09:30:00.000Z' }] } as T
      if (path.includes('/guest-feedback/')) {
        decisions.push(String(init.body))
        return { decided: true } as T
      }
      return {
        shares: [
          {
            id: shareId,
            allowFeedback: true,
            expiresAt: '2099-01-01T00:00:00.000Z',
            revokedAt: null,
            firstOpenedAt: '2026-12-15T09:10:00.000Z',
            lastOpenedAt: '2026-12-15T09:10:00.000Z',
            openCount: 1,
            bound: true,
            createdAt: '2026-12-15T09:00:00.000Z',
          },
        ],
      } as T
    },
  }
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <GuestShareDialog
        client={client}
        workspaceId="00000000-0000-4000-8000-00000000000a"
        channelId="00000000-0000-4000-8000-00000000000b"
        title="Login bug"
        messages={messages}
        agents={agents}
        linkOrigin="https://adea.example"
        onUseSuggestion={(text) => drafts.push(text)}
        onClose={() => undefined}
      />
    ),
    root
  )
  await settle()
  expect(document.body.textContent).toContain('Opened once')
  buttonNamed('Suggestions')!.click()
  await settle()
  expect(document.body.textContent).toContain('Ship the smaller fix.')
  expect(drafts).toEqual([])
  buttonNamed('Use as draft')!.click()
  await settle()
  expect(decisions).toEqual([JSON.stringify({ decision: 'used' })])
  expect(drafts).toEqual(['Ship the smaller fix.'])
})

test('says so when this ADEA has guest links off', async () => {
  const client = {
    async relayJson<T>(): Promise<T> {
      throw new ApiClientError('Not found', 404, 'not_found')
    },
  }
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <GuestShareDialog
        client={client}
        workspaceId="00000000-0000-4000-8000-00000000000a"
        channelId="00000000-0000-4000-8000-00000000000b"
        title="Login bug"
        messages={messages}
        agents={agents}
        linkOrigin="https://adea.example"
        onUseSuggestion={() => undefined}
        onClose={() => undefined}
      />
    ),
    root
  )
  await settle()
  expect(document.body.textContent).toContain('Guest links aren’t turned on for this ADEA.')
  expect(buttonNamed('New guest link')).toBeUndefined()
})
