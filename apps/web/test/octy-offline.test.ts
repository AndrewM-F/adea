// Octy without a network (adea#432): what is kept, for whom, how it is sealed, and that nothing kept
// ever stands in for the server's own answer, an approval or another machine.
import { describe, expect, spyOn, test } from 'bun:test'
import { IDBFactory } from 'fake-indexeddb'
import { ApiClientError } from '@adea-ai/api-client'

import { keepPagesForOffline } from '../src/lib/offline/account'
import { readSignedIn } from '../src/lib/offline/session'
import { openDatabase } from '../src/lib/offline/database'
import { createOfflineFetch, keptReadPath } from '../src/lib/offline/fetch'
import { OFFLINE_DATABASE, OFFLINE_LOCK, OFFLINE_STORES } from '../src/lib/offline/names'
import {
  createOfflineStore,
  OUTBOX_LIFETIME_MS,
  unsentVerdict,
  type UnsentMessage,
} from '../src/lib/offline/store'
import { answerDocument, answerFile, shellRoute } from '../src/service-worker/shell'

const DAY = 24 * 60 * 60_000
const channels = '/api/v1/workspaces/ws-1/channels'

function setup(factory = new IDBFactory()) {
  const clock = { now: 1_800_000_000_000 }
  const database = openDatabase(OFFLINE_DATABASE, OFFLINE_STORES, factory)
  const open = () => createOfflineStore({ database, now: () => clock.now })
  return { clock, database, factory, open, store: open() }
}

const message = (id: string, queuedAt: number): UnsentMessage => ({
  workspaceId: 'ws-1',
  channelId: 'ch-1',
  submission: { artifactIds: [], bodyText: `Secret ${id}`, idempotencyKey: id, mentions: [] },
  machineId: 'mac',
  queuedAt,
})

describe('the store', () => {
  test('keeps nothing until the server says who is signed in', async () => {
    const { store } = setup()
    await store.saveAnswer(channels, '[]')
    expect(await store.readAnswer(channels)).toBeUndefined()
    expect(await store.queue(message('a', 1))).toBe(false)
  })

  test('says how much is kept, and deleting it leaves drafts and unsent messages', async () => {
    const { store } = setup()
    expect(await store.answersSize()).toBe(0)
    await store.confirm('person-a')
    await store.saveAnswer(channels, '["kept"]')
    await store.saveDraft('ws-1/ch-1', 'half a thought')
    await store.queue(message('b', 2))
    expect(await store.answersSize()).toBe('["kept"]'.length)
    await store.dropAnswers(() => true)
    expect(await store.answersSize()).toBe(0)
    expect(await store.readAnswer(channels)).toBeUndefined()
    expect(await store.readDraft('ws-1/ch-1')).toBe('half a thought')
    expect(await store.unsent()).toHaveLength(1)
  })

  test('opens again after a reload without the server, for the same account', async () => {
    const { clock, open, store } = setup()
    await store.confirm('person-a')
    await store.saveAnswer(channels, '["kept"]')
    await store.saveDraft('ws-1/ch-1', 'half a thought')
    await store.queue(message('b', 2))
    await store.queue(message('a', 1))
    const later = open()
    expect(await later.readAnswer(channels)).toEqual({ body: '["kept"]', savedAt: clock.now })
    expect(await later.readDraft('ws-1/ch-1')).toBe('half a thought')
    expect((await later.unsent()).map(({ submission }) => submission.idempotencyKey)).toEqual([
      'a',
      'b',
    ])
  })

  test('holds no readable text and a key that cannot be exported', async () => {
    const { database, store } = setup()
    await store.confirm('person-a')
    await store.saveAnswer(channels, '["Secret plan"]')
    await store.saveDraft('ws-1/ch-1', 'Secret draft')
    await store.queue(message('a', 1))
    for (const name of ['responses', 'drafts', 'outbox'])
      for (const [, value] of await database.entries<{ data: ArrayBuffer }>(name)) {
        expect(Object.keys(value).toSorted()).toEqual(['data', 'iv'])
        expect(new TextDecoder().decode(value.data)).not.toContain('Secret')
      }
    const vault = await database.get<{ key: CryptoKey }>('meta', 'vault')
    expect(vault!.key.extractable).toBe(false)
  })

  test('refuses a record moved to another place', async () => {
    const { database, store } = setup()
    await store.confirm('person-a')
    await store.saveDraft('ws-1/ch-1', 'for one')
    await database.put('drafts', 'ws-1/ch-2', await database.get('drafts', 'ws-1/ch-1'))
    expect(await store.readDraft('ws-1/ch-2')).toBeUndefined()
  })

  test('deletes everything when another person signs in, and on sign-out', async () => {
    const { database, open, store } = setup()
    await store.confirm('person-a')
    await store.saveAnswer(channels, '[]')
    await store.queue(message('a', 1))
    const other = open()
    await other.confirm('person-b')
    expect(await other.readAnswer(channels)).toBeUndefined()
    expect(await database.keys('outbox')).toEqual([])
    // The first tab still thinks it is person A: nothing opens or is written for it.
    await store.saveAnswer(channels, '["a"]')
    expect(await database.keys('responses')).toEqual([])
    await other.saveAnswer(channels, '["b"]')
    await other.purge()
    expect(await database.keys('responses')).toEqual([])
    expect(await database.get('meta', 'vault')).toBeUndefined()
  })

  test('a lost session drops the answers and holds unsent work for the same person', async () => {
    const { database, open, store } = setup()
    await store.confirm('person-a')
    await store.saveAnswer(channels, '[]')
    await store.queue(message('a', 1))
    await store.lock()
    expect(await database.keys('responses')).toEqual([])
    const later = open()
    expect(await later.unsent()).toEqual([])
    await later.confirm('person-a')
    expect(await later.unsent()).toHaveLength(1)
  })

  test('a page never keeps its own things for the next person', async () => {
    const { database, open, store } = setup()
    await store.confirm('person-a')
    // Signed out in another tab, and someone else signed in there.
    await open().confirm('person-a')
    await store.lock()
    const theirs = open()
    expect(await theirs.confirm('person-b')).toBe('replaced')
    expect(await store.queue(message('a', 1))).toBe(false)
    await store.saveDraft('ws-1/ch-1', 'from the first person')
    expect(await store.confirm('person-b')).toBe('other-page')
    expect(await store.queue(message('a', 1))).toBe(false)
    expect(await database.keys('outbox')).toEqual([])
    expect(await database.keys('drafts')).toEqual([])
    // Its lost session does not take the next person's answers along.
    await theirs.saveAnswer(channels, '["b"]')
    await store.lock()
    expect(await theirs.readAnswer(channels)).toBeDefined()
  })

  test('a page that opened without the server is not another person’s either', async () => {
    const { open, store } = setup()
    await store.confirm('person-a')
    await store.saveDraft('ws-1/ch-1', 'mine')
    const offline = open()
    expect(await offline.readDraft('ws-1/ch-1')).toBe('mine')
    expect(await offline.confirm('person-b')).toBe('other-page')
    expect(await offline.readDraft('ws-1/ch-1')).toBeUndefined()
  })

  test('asks who is signed in before it opens, when the server answers', async () => {
    const { database, store } = setup()
    await store.confirm('person-a')
    await store.saveDraft('ws-1/ch-1', 'mine')
    let owner: string | null | undefined = 'person-b'
    const start = () => createOfflineStore({ database, owner: async () => owner })
    // The clock of the vault is the test's own, so read with it.
    expect(await start().readDraft('ws-1/ch-1')).toBeUndefined()
    owner = undefined
    expect(await start().readDraft('ws-1/ch-1')).toBe('mine')
  })

  test('a sign-in page in another tab does not stop the person who stays signed in', async () => {
    const { clock, database } = setup()
    let owner: string | undefined = 'person-a'
    const store = createOfflineStore({
      database,
      now: () => clock.now,
      owner: async () => owner,
    })
    await store.confirm('person-a')
    await database.put('meta', OFFLINE_LOCK, true)
    expect(await store.queue(message('a', 1))).toBe(true)
    clock.now += DAY
    owner = undefined
    await database.put('meta', OFFLINE_LOCK, true)
    expect(await store.queue(message('b', 1))).toBe(false)
  })

  test('a visit to sign-in closes it until the server names the person', async () => {
    const { database, store } = setup()
    await store.confirm('person-a')
    await store.saveAnswer(channels, '[]')
    await database.put('meta', OFFLINE_LOCK, true)
    expect(await store.readAnswer(channels)).toBeUndefined()
    await store.confirm('person-a')
    expect(await store.readAnswer(channels)).toBeDefined()
  })

  test('expires after a month, and drops the oldest when full', async () => {
    const { clock, open, store } = setup()
    await store.confirm('person-a')
    const large = 'x'.repeat(1_400_000)
    for (let index = 0; index < 16; index += 1) {
      clock.now += 1
      await store.saveAnswer(`${channels}?${index}`, large)
    }
    expect(await store.readAnswer(`${channels}?0`)).toBeUndefined()
    expect(await store.readAnswer(`${channels}?15`)).toBeDefined()
    clock.now += 31 * DAY
    expect(await open().readAnswer(`${channels}?15`)).toBeUndefined()
  })

  test('makes room when the device is short of space', async () => {
    const { clock, database } = setup()
    let refusals = 1
    const store = createOfflineStore({
      now: () => clock.now,
      database: {
        ...database,
        write: async (changes) => {
          const answer = changes.some((change) => change.store === 'responses' && 'value' in change)
          if (answer && (await database.keys('responses')).length === 2 && refusals-- > 0)
            throw new DOMException('full', 'QuotaExceededError')
          return database.write(changes)
        },
      },
    })
    await store.confirm('person-a')
    for (const name of ['a', 'b', 'c']) {
      clock.now += 1
      await store.saveAnswer(`${channels}?${name}`, 'x'.repeat(100))
    }
    expect(await store.readAnswer(`${channels}?a`)).toBeUndefined()
    expect(await store.readAnswer(`${channels}?c`)).toBeDefined()
  })
})

test('only the server can say that nobody is signed in', async () => {
  expect(
    await readSignedIn(async () =>
      Response.json({ user: { id: 'person-a' }, session: { id: 'sign-in-1' } })
    )
  ).toEqual({ owner: 'person-a', sessionId: 'sign-in-1' })
  expect(await readSignedIn(async () => Response.json(null))).toBeNull()
  expect(await readSignedIn(async () => new Response('', { status: 503 }))).toBeUndefined()
  expect(
    await readSignedIn(async () => {
      throw new TypeError('Failed to fetch')
    })
  ).toBeUndefined()
})

test('an unsent message never moves to another machine or goes out late', () => {
  const now = 10 * DAY
  expect(unsentVerdict(message('a', now - 1), 'mac', now)).toBe('send')
  expect(unsentVerdict(message('a', now - 1), 'linux', now)).toBe('machine-changed')
  expect(unsentVerdict(message('a', now - 1), null, now)).toBe('machine-changed')
  expect(unsentVerdict({ machineId: null, queuedAt: now }, 'mac', now)).toBe('send')
  expect(unsentVerdict(message('a', now - OUTBOX_LIFETIME_MS - 1), 'mac', now)).toBe('expired')
})

const nothing = async () => Response.json([])
async function transport(slowMs?: number) {
  const { clock, store } = setup()
  await store.confirm('person-a')
  const seen: (string | number | undefined)[] = []
  let answer: () => Promise<Response> = nothing
  const read = createOfflineFetch({
    fetch: () => answer(),
    store,
    onOnline: () => seen.push('online'),
    onOffline: (savedAt) => seen.push(savedAt),
    onNewer: () => seen.push('newer'),
    ...(slowMs === undefined ? {} : { slowMs }),
  })
  return { clock, read, seen, store, answers: (next: typeof answer) => (answer = next) }
}

const fails = async () => {
  throw new TypeError('Failed to fetch')
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 20))

describe('reads without a network', () => {
  test('keeps lists and conversations, never what is about now or a secret', () => {
    for (const kept of [
      '/api/workspaces',
      channels,
      `${channels}/ch-1/messages?tail=true&limit=50`,
      '/api/v1/workspaces/ws-1/tasks/t-1',
      '/api/v1/workspaces/ws-1/projects',
      '/api/v1/workspaces/ws-1/relay/keyring',
    ])
      expect(keptReadPath(kept)).toBe(kept)
    for (const refused of [
      '/api/v1/workspaces/ws-1/relay/presence',
      '/api/v1/workspaces/ws-1/relay/machines',
      '/api/v1/workspaces/ws-1/relay/session-approvals',
      '/api/v1/workspaces/ws-1/relay/keyring?approvers=1',
      '/api/v1/workspaces/ws-1/model-profiles',
      '/api/v1/workspaces/ws-1/search?q=x',
      '/api/v1/account/push',
      `${channels}/ch-1/messages?afterSequence=4`,
    ])
      expect(keptReadPath(refused)).toBeUndefined()
    expect(keptReadPath(channels, 'POST')).toBeUndefined()
  })

  test('shows the last answer with its age only when the network fails', async () => {
    const { answers, clock, read, seen } = await transport()
    answers(async () => Response.json([{ id: 'ch-1' }]))
    await read(channels)
    await settled()
    const savedAt = clock.now
    clock.now += 5_000
    answers(fails)
    expect(await (await read(channels)).json()).toEqual([{ id: 'ch-1' }])
    expect(seen).toEqual(['online', savedAt])
    await expect(read(`${channels}/other/messages`)).rejects.toThrow('Failed to fetch')
  })

  test('a refusal stands, and takes back what was kept', async () => {
    const { answers, read, store } = await transport()
    await read(channels)
    await settled()
    answers(async () => Response.json({ code: 'forbidden' }, { status: 403 }))
    expect((await read(channels)).status).toBe(403)
    await settled()
    expect(await store.readAnswer(channels)).toBeUndefined()
  })

  test('a revoked session drops every answer', async () => {
    const { answers, read, store } = await transport()
    await read(channels)
    await settled()
    answers(async () => Response.json({}, { status: 401 }))
    expect((await read('/api/workspaces')).status).toBe(401)
    await settled()
    answers(fails)
    expect(await store.readAnswer(channels)).toBeUndefined()
    await expect(read(channels)).rejects.toThrow()
  })

  test('a workspace that is gone from the list takes its answers with it', async () => {
    const { answers, read, store } = await transport()
    await read(channels)
    await read('/api/v1/workspaces/ws-2/channels')
    await settled()
    answers(async () => Response.json([{ id: 'ws-2' }]))
    await read('/api/workspaces')
    await settled()
    expect(await store.readAnswer(channels)).toBeUndefined()
    expect(await store.readAnswer('/api/v1/workspaces/ws-2/channels')).toBeDefined()
  })

  test('never answers a write, and passes a cancelled read on', async () => {
    const { answers, read } = await transport()
    await read(channels)
    await settled()
    answers(fails)
    await expect(read(channels, { method: 'POST' })).rejects.toThrow('Failed to fetch')
    answers(async () => {
      throw new DOMException('gone', 'AbortError')
    })
    await expect(read(channels)).rejects.toThrow('gone')
  })

  test('does not wait long on a dead connection', async () => {
    const { answers, read, seen } = await transport(5)
    await read(channels)
    await settled()
    answers(() => new Promise(() => undefined))
    expect((await read(channels)).status).toBe(200)
    expect(seen).toEqual(['online'])
    await settled()
    expect(seen.at(-1)).toBeNumber()
  })

  test('a slow server is not offline, and is read again only for something newer', async () => {
    const { answers, read, seen } = await transport(10)
    await read(channels)
    await settled()
    answers(late([]))
    await read(channels)
    await settled()
    expect(seen).toEqual(['online', 'online'])
    answers(late([{ id: 'new' }]))
    expect(await (await read(channels)).json()).toEqual([])
    await settled()
    expect(seen.at(-1)).toBe('newer')
    expect(await (await read(channels)).json()).toEqual([{ id: 'new' }])
    await settled()
    expect(seen.filter((entry) => entry === 'newer')).toHaveLength(1)
  })
})

const late = (body: unknown) => async () => {
  await new Promise((resolve) => setTimeout(resolve, 15))
  return Response.json(body)
}

const basic = (body: string, type = 'text/html') => {
  const response = new Response(body, { headers: { 'content-type': type } })
  Object.defineProperty(response, 'type', { value: 'basic' })
  return response
}

describe('the background worker', () => {
  const origin = 'https://octy.test'

  function environment(answer: (request: Request) => Promise<Response>) {
    const kept = new Map<string, Map<string, Response>>()
    const open = async (name: string) => {
      const entries = kept.get(name) ?? new Map<string, Response>()
      kept.set(name, entries)
      return {
        match: async (key: string) => entries.get(key)?.clone(),
        put: async (key: string, response: Response) => void entries.set(key, response),
        delete: async (key: string) => entries.delete(key),
        keys: async () => [...entries.keys()],
      } as unknown as Cache
    }
    return { caches: { open }, fetch: answer, origin, kept }
  }
  test('leaves the API, other sites and writes alone', () => {
    const route = (url: string, mode = 'cors', method = 'GET') =>
      shellRoute({ url: `${origin}${url}`, mode, method }, origin)
    expect(route('/api/v1/workspaces/ws-1/channels')).toBeNull()
    expect(route('/api/auth/get-session')).toBeNull()
    expect(route('/home', 'navigate', 'POST')).toBeNull()
    expect(route('/guest', 'navigate')).toBeNull()
    expect(route('/home', 'navigate')).toBe('document')
    expect(route('/auth/sign-in', 'navigate')).toBe('sign-in')
    // Changing a password is not someone else signing in.
    expect(route('/auth/reset-password', 'navigate')).toBeNull()
    expect(route('/start-assets/a.js')).toBe('hashed-file')
    expect(
      shellRoute({ url: 'https://other.test/fonts/a', mode: 'cors', method: 'GET' }, origin)
    ).toBe(null)
  })

  test('opens a kept page offline, and any other through Home', async () => {
    let online = true
    const env = environment(async (request) => {
      if (!online) throw new TypeError('offline')
      return basic(new URL(request.url).pathname)
    })
    const read = (path: string) => answerDocument(env, new Request(`${origin}${path}`))
    online = false
    expect((await read('/tasks')).status).toBe(503)
    online = true
    await read('/home')
    await read('/tasks?filter=1')
    online = false
    expect(await (await read('/tasks')).text()).toBe('/tasks')
    const elsewhere = await read('/agents/w/c?x=1')
    expect(elsewhere.status).toBe(302)
    expect(elsewhere.headers.get('location')).toBe(
      `${origin}/home?open=${encodeURIComponent('/agents/w/c?x=1')}`
    )
  })

  test('never keeps a sign-in page or a failure as a page', async () => {
    const redirected = basic('sign in')
    Object.defineProperty(redirected, 'redirected', { value: true })
    const answers = [redirected, new Response('down', { status: 500 })]
    const env = environment(async () => answers.shift()!)
    await answerDocument(env, new Request(`${origin}/home`))
    await answerDocument(env, new Request(`${origin}/home`))
    expect([...env.kept.values()].every((entries) => entries.size === 0)).toBe(true)
  })

  test('reads a hashed file once', async () => {
    let reads = 0
    const env = environment(async () => (reads++, basic('code', 'text/javascript')))
    const file = () => answerFile(env, new Request(`${origin}/start-assets/a.js`), 'hashed-file')
    await file()
    expect(await (await file()).text()).toBe('code')
    expect(reads).toBe(1)
  })
})

const conflict = (text: string) => new ApiClientError(text, 409, 'conversation_conflict')

test('a message that arrived unacknowledged is recognised, not sent twice', async () => {
  const { alreadyArrived } = await import('../src/lib/offline/unsent')
  expect(alreadyArrived(conflict('Message idempotency conflict'))).toBe(true)
  expect(alreadyArrived(conflict('Message thread conflict'))).toBe(false)
  expect(alreadyArrived(new TypeError('Failed to fetch'))).toBe(false)
})

const set = (values: object) => {
  for (const [name, value] of Object.entries(values))
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
}

// A page's file that does not load is announced like this, and the router then loads the page on
// screen again unless the announcement is stopped.
const reloads = () => globalThis.dispatchEvent(new Event('vite:preloadError', { cancelable: true }))

test('keeps the first page’s files once the worker is in charge, never at the cost of the page', async () => {
  // As a browser does it: `ready` answers while the worker still starts, and a fetch passes a worker
  // by until it takes the page over.
  let controller: object | null = null
  const passed: string[] = []
  const container = Object.assign(new EventTarget(), {
    ready: Promise.resolve({}),
    get controller() {
      return controller
    },
  })
  const file = 'https://octy.test/start-assets/index-abc.js'
  const outside = {
    navigator: globalThis.navigator,
    location: globalThis.location,
    caches: globalThis.caches,
    fetch: globalThis.fetch,
  }
  const entries = spyOn(performance, 'getEntriesByType').mockReturnValue([
    { name: file },
  ] as unknown as PerformanceEntryList)
  set({
    navigator: { serviceWorker: container },
    location: { origin: 'https://octy.test' },
    caches: { open: async () => ({ put: async () => undefined }) },
    fetch: async (name: string) => {
      if (controller) passed.push(name)
      return new Response('')
    },
  })
  let reloaded: boolean | undefined
  try {
    const keeping = keepPagesForOffline(async () => {
      reloaded = reloads()
    })
    await new Promise((resolve) => setTimeout(resolve))
    controller = {}
    container.dispatchEvent(new Event('controllerchange'))
    await keeping
    expect(passed).toEqual([file, '/home'])
    // Losing the connection while pages are fetched ahead costs nothing on screen; a page the person
    // opens themselves still recovers from a new release.
    expect(reloaded).toBe(false)
    expect(reloads()).toBe(true)
  } finally {
    set(outside)
    entries.mockRestore()
  }
})
