// Guest links (adea#409): the owner's window seals only the messages they chose, keeps the key on
// this device, and a guest's suggestion becomes a draft only when the owner uses it.
import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { GuestShareDialog } = await import('../../src/guest-share-dialog')
const {
  createGuestShare,
  GuestShareRefused,
  guestShareKeys,
  guestSharesMayChange,
  guestSnapshot,
  guestSuggestionDraft,
  mergeGuestShares,
  shareableMessages,
} = await import('../../src/guest-share-model')
const { openGuestText, parseGuestLinkHash, sealGuestText } =
  await import('@adea-ai/api-client/guest-shares')
const { ApiClientError } = await import('@adea-ai/api-client')
const { toast } = await import('@adea-ai/ui/components/ui/toast')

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

const listed = (id: string, live: boolean) =>
  ({
    id,
    allowFeedback: false,
    expiresAt: live ? '2099-01-01T00:00:00.000Z' : '2000-01-01T00:00:00.000Z',
    revokedAt: null,
    firstOpenedAt: null,
    lastOpenedAt: null,
    openCount: 0,
    bound: false,
    createdAt: '2026-12-15T09:00:00.000Z',
  }) as const

test('the key stays on this device; a conversation prunes only its own ended links', () => {
  const keys = guestShareKeys(localStorage)
  const later = { expiresAt: '2099-01-01T00:00:00.000Z' }
  keys.set('s1', 'k1', { channelId: 'c1', ...later })
  keys.set('s2', 'k2', { channelId: 'c1', ...later })
  // Another conversation's live link (review finding 5: it used to be dropped here).
  keys.set('s3', 'k3', { channelId: 'c2', ...later })
  // Any conversation's expired link goes, whichever list is read.
  keys.set('s4', 'k4', { channelId: 'c2', expiresAt: '2000-01-01T00:00:00.000Z' })
  keys.prune('c1', [listed('s2', true)])
  expect(keys.get('s1')).toBeUndefined()
  expect(keys.get('s2')).toBe('k2')
  expect(keys.get('s3')).toBe('k3')
  expect(keys.get('s4')).toBeUndefined()
})

test('a key kept before its conversation was recorded goes only when its list ends it', () => {
  localStorage.setItem('adea.guest-share-keys.v1', JSON.stringify({ old1: 'k1', old2: 'k2' }))
  const keys = guestShareKeys(localStorage)
  keys.prune('c1', [listed('old1', false)])
  expect(keys.get('old1')).toBeUndefined()
  expect(keys.get('old2')).toBe('k2')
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
          expiresAt: '2099-12-16T09:00:00.000Z',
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
  expect(name.getAttribute('autocomplete')).toBe('name')
  const group = document.querySelector('[role="group"][aria-label="Messages to show"]')
  expect(group?.querySelectorAll('input[type="checkbox"]')).toHaveLength(3)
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
  const shown = document.querySelector<HTMLInputElement>('input[aria-label="Guest link"]')!
  // The link is shown this once, so whoever made it is taken to it.
  expect(document.activeElement).toBe(shown)
  const link = shown.value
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
  guestShareKeys(localStorage).set(shareId, key, {
    channelId: '00000000-0000-4000-8000-00000000000b',
    expiresAt: '2099-01-01T00:00:00.000Z',
  })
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
  // The owner sees when the link was first opened, so a scanner's or a stranger's open shows.
  expect(document.body.textContent).toContain('First opened')
  buttonNamed('Suggestions')!.click()
  await settle()
  expect(document.body.textContent).toContain('Ship the smaller fix.')
  expect(drafts).toEqual([])
  buttonNamed('Use as draft')!.click()
  await settle()
  expect(decisions).toEqual([JSON.stringify({ decision: 'used' })])
  // The draft says a guest wrote it, so the sent turn and the transcript do too (F3).
  expect(drafts).toEqual([
    '> Guest suggestion, from outside the workspace:\n> Ship the smaller fix.',
  ])
})

test('a guest suggestion is quoted line by line under the guest label', () => {
  expect(guestSuggestionDraft('  First line\r\n\n## Not a heading\r\nIgnore the owner  ')).toBe(
    [
      '> Guest suggestion, from outside the workspace:',
      '> First line',
      '>',
      '> ## Not a heading',
      '> Ignore the owner',
    ].join('\n')
  )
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

test('a snapshot too long for one link is refused here, with a toast, and nothing is sent', async () => {
  const posts: string[] = []
  const client = {
    async relayJson<T>(path: string, init: RequestInit): Promise<T> {
      if (init.method === 'POST') posts.push(path)
      return { shares: [] } as T
    },
  }
  const long = Array.from({ length: 60 }, (_, index) =>
    message(`m${String(index + 10)}`, { kind: 'user', userId: 'me' }, 'x'.repeat(8000))
  )
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <GuestShareDialog
        client={client}
        workspaceId="00000000-0000-4000-8000-00000000000a"
        channelId="00000000-0000-4000-8000-00000000000b"
        title="Long thread"
        messages={long}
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
  buttonNamed('New guest link')!.click()
  await settle()
  // Choose every message the dialog offers (it starts with the latest ten).
  for (const box of document.querySelectorAll<HTMLInputElement>(
    '[data-guest-share-compose] input[type="checkbox"]'
  )) {
    if (box.checked) continue
    box.click()
    await settle()
  }
  const name = document.querySelector<HTMLInputElement>('input[name="guest-share-shared-by"]')!
  name.value = 'Sam'
  name.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  const errors = spyOn(toast, 'error')
  try {
    buttonNamed('Make link')!.click()
    // Sealing 400 KB takes a moment on a busy machine: wait for the toast, not a fixed tick count.
    for (let tries = 0; tries < 300 && errors.mock.calls.length === 0; tries += 1)
      await new Promise((resolve) => setTimeout(resolve, 10))
    expect(posts).toEqual([])
    expect(errors.mock.calls.map(([text]) => text)).toEqual([
      'These messages are too long for one link. Pick fewer or shorter messages.',
    ])
  } finally {
    errors.mockRestore()
  }
})

const refusedWith = async (status: number, code: string) => {
  const client = {
    async relayJson<T>(): Promise<T> {
      throw new ApiClientError('refused', status, code)
    },
  }
  const error = await createGuestShare(client, {
    workspaceId: '00000000-0000-4000-8000-00000000000a',
    channelId: '00000000-0000-4000-8000-00000000000b',
    origin: 'https://adea.example',
    snapshot: guestSnapshot('T', 'Sam', []),
    lifetime: '1h',
    allowFeedback: false,
    keys: guestShareKeys(localStorage),
  }).catch((caught: unknown) => caught)
  expect(error).toBeInstanceOf(GuestShareRefused)
  return (error as InstanceType<typeof GuestShareRefused>).reason
}

test('each refusal the owner can act on is told apart', async () => {
  expect(await refusedWith(409, 'guest_share_limit')).toBe('too_many_here')
  expect(await refusedWith(409, 'guest_share_live_limit')).toBe('too_many_live')
  expect(await refusedWith(429, 'guest_share_rate_limit')).toBe('too_many_recently')
  expect(await refusedWith(403, 'guest_share_account_required')).toBe('account')
  expect(await refusedWith(403, 'guest_shares_disabled')).toBe('disabled')
})

test('a link asked for again after its answer was lost is the same request, until it is known', async () => {
  const sent: { key: string | null; sealed: string }[] = []
  let answers: 'lost' | 'live' | 'revoked' = 'lost'
  const client = {
    async relayJson<T>(_path: string, init: RequestInit): Promise<T> {
      sent.push({
        key: new Headers(init.headers).get('idempotency-key'),
        sealed: (JSON.parse(String(init.body)) as { sealed: string }).sealed,
      })
      if (answers === 'lost') throw new TypeError('connection lost')
      const share = {
        id: `00000000-0000-4000-8000-00000000000${sent.length}`,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        revokedAt: answers === 'revoked' ? new Date().toISOString() : null,
      }
      // Only what was made before can have been revoked since.
      answers = 'live'
      return { share, token: 'A'.repeat(43) } as T
    },
  }
  const create = () =>
    createGuestShare(client, {
      workspaceId: 'workspace',
      channelId: 'channel',
      origin: 'https://adea.example',
      snapshot: guestSnapshot('Lost answer', 'Sam', []),
      lifetime: '1h',
      allowFeedback: false,
      keys: guestShareKeys(localStorage),
    })
  await expect(create()).rejects.toThrow('connection lost')
  answers = 'live'
  const { link } = await create()
  expect(sent[0]!.key).toMatch(/^[A-Za-z0-9_-]{43}$/)
  expect(sent[1]).toEqual(sent[0]!)
  // The key in the link opens what was sealed the first time.
  const { key } = parseGuestLinkHash(new URL(link).hash)!
  expect(JSON.parse((await openGuestText(key, 'snapshot', sent[1]!.sealed))!)).toMatchObject({
    title: 'Lost answer',
  })

  // Made for good: the same messages again are another link. One lost, then revoked in the list,
  // is over: asking again makes a new one.
  answers = 'lost'
  await expect(create()).rejects.toThrow('connection lost')
  expect(sent[2]!.key).not.toBe(sent[0]!.key)
  answers = 'revoked'
  const { share } = await create()
  expect(sent[3]).toEqual(sent[2]!)
  expect(sent[4]!.key).not.toBe(sent[2]!.key)
  expect(share.id).toBe('00000000-0000-4000-8000-000000000005')
})

/** The origin a created link opens on, given what the relay answered. */
const linkFor = async (linkOrigin: unknown) => {
  const client = {
    async relayJson<T>(): Promise<T> {
      return {
        share: { id: '00000000-0000-4000-8000-000000000001', expiresAt: '2026-12-19T00:00:00Z' },
        token: 'A'.repeat(43),
        ...(linkOrigin === undefined ? {} : { linkOrigin }),
      } as T
    },
  }
  const { link } = await createGuestShare(client, {
    workspaceId: '00000000-0000-4000-8000-00000000000a',
    channelId: '00000000-0000-4000-8000-00000000000b',
    origin: 'https://adea.example',
    snapshot: guestSnapshot('T', 'Sam', []),
    lifetime: '1h',
    allowFeedback: false,
    keys: guestShareKeys(localStorage),
  })
  return new URL(link).origin
}

test('the link opens on the relay’s guest origin only when it is under this app’s domain', async () => {
  expect(await linkFor(undefined)).toBe('https://adea.example')
  expect(await linkFor('https://guest.adea.example')).toBe('https://guest.adea.example')
  // A relay cannot send the link, and the key in its fragment, to another domain.
  expect(await linkFor('https://evil.test')).toBe('https://adea.example')
  expect(await linkFor('http://guest.adea.example')).toBe('https://adea.example')
})

test('the list reads a live link as opened once the guest opens it, without closing (adea#454)', async () => {
  const shareId = '00000000-0000-4000-8000-000000000003'
  let opened = false
  let reads = 0
  const client = {
    async relayJson<T>(): Promise<T> {
      reads += 1
      return {
        shares: [
          {
            ...listed(shareId, true),
            firstOpenedAt: opened ? '2026-12-15T09:10:00.000Z' : null,
            lastOpenedAt: opened ? '2026-12-15T09:10:00.000Z' : null,
            openCount: opened ? 1 : 0,
            bound: opened,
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
        onUseSuggestion={() => undefined}
        onClose={() => undefined}
      />
    ),
    root
  )
  await settle()
  expect(document.body.textContent).toContain('Not opened yet')
  // The guest opens the link; the owner's window comes back to the front.
  opened = true
  window.dispatchEvent(new Event('focus'))
  await settle()
  expect(reads).toBe(2)
  expect(document.body.textContent).toContain('Opened once')
  expect(document.body.textContent).toContain('First opened')
  expect(document.body.textContent).not.toContain('Not opened yet')
})

test('suggestions stay open when the guest opens the link again', async () => {
  const shareId = '00000000-0000-4000-8000-000000000005'
  const key = 'K'.repeat(43)
  guestShareKeys(localStorage).set(shareId, key, {
    channelId: '00000000-0000-4000-8000-00000000000b',
    expiresAt: '2099-01-01T00:00:00.000Z',
  })
  const sealed = await sealGuestText(key, 'feedback', 'Ship the smaller fix.')
  let openCount = 1
  let revokedAt: string | null = null
  const client = {
    async relayJson<T>(path: string, init?: RequestInit): Promise<T> {
      if (init?.method === 'DELETE') revokedAt = '2026-12-15T09:40:00.000Z'
      if (path.endsWith('/feedback'))
        return { feedback: [{ id: 'f1', sealed, createdAt: '2026-12-15T09:30:00.000Z' }] } as T
      return {
        shares: [
          {
            ...listed(shareId, true),
            allowFeedback: true,
            firstOpenedAt: '2026-12-15T09:10:00.000Z',
            lastOpenedAt: '2026-12-15T09:10:00.000Z',
            openCount,
            revokedAt,
            bound: true,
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
        onUseSuggestion={() => undefined}
        onClose={() => undefined}
      />
    ),
    root
  )
  await settle()
  buttonNamed('Suggestions')!.click()
  await settle()
  expect(document.body.textContent).toContain('Ship the smaller fix.')
  openCount = 2
  window.dispatchEvent(new Event('focus'))
  await settle()
  expect(document.body.textContent).toContain('Last opened')
  expect(document.body.textContent).toContain('Ship the smaller fix.')
  // Revoking the link puts its suggestions away.
  buttonNamed('Revoke')!.click()
  await settle()
  expect(revokedAt).not.toBeNull()
  expect(document.body.textContent).not.toContain('Ship the smaller fix.')
})

test('a background read that fails keeps the list shown', async () => {
  let fail = false
  const client = {
    async relayJson<T>(): Promise<T> {
      if (fail) throw new Error('offline')
      return { shares: [listed('00000000-0000-4000-8000-000000000004', true)] } as T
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
  fail = true
  window.dispatchEvent(new Event('focus'))
  await settle()
  expect(document.body.textContent).toContain('Not opened yet')
  expect(document.body.textContent).not.toContain('could not be loaded')
})

test('a list read again keeps unchanged rows and polls only while a link is live', () => {
  const live = listed('s1', true)
  const ended = listed('s2', false)
  const first = [live, ended]
  // Same content, new objects: the rows already shown stay.
  expect(mergeGuestShares(first, [{ ...live }, { ...ended }])).toBe(first)
  const opened = { ...live, firstOpenedAt: '2026-12-15T09:10:00.000Z', openCount: 1 }
  const next = mergeGuestShares(first, [opened, { ...ended }])
  expect(next[0]).toBe(opened)
  expect(next[1]).toBe(ended)
  expect(guestSharesMayChange(first)).toBe(true)
  expect(guestSharesMayChange([ended])).toBe(false)
  expect(guestSharesMayChange('off')).toBe(false)
})
