// The guest-share dialog's hot paths: it offers only the latest readable messages, labels a row
// and its dates once per change, keeps unchanged share rows and device keys without serializing or
// reparsing them, and typing the owner's name does not rebuild the message list.
import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'https://adea.test/' })

const {
  createGuestShareKeyStore,
  guestShareRowStatus,
  mergeGuestShareRows,
  projectShareableMessages,
  resolveShareableMessage,
} = await import('../../src/guest-share-dialog-projection')
const {
  guestShareKeys,
  guestShareState,
  guestSharesMayChange,
  guestSnapshot,
  isLiveGuestShare,
  mergeGuestShares,
  shareableMessages,
} = await import('../../src/guest-share-model')
const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  localStorage.clear()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  await flush()
  for (let index = 0; index < 8; index += 1) await Promise.resolve()
  await flush()
}

const message = (
  id: string,
  sender:
    | { kind: 'user'; userId: string }
    | { kind: 'agent'; agentId: string }
    | { kind: 'system' },
  bodyText: string,
  extra: { deleted?: boolean } = {}
) => ({
  id,
  sender,
  bodyText,
  artifactIds: [],
  channelId: 'c',
  createdAt: '2026-12-15T09:00:00.000Z',
  deleted: extra.deleted ?? false,
  mentions: [],
  sequence: Number(id.slice(1)),
  updatedAt: '2026-12-15T09:00:00.000Z',
  version: 1,
  workspaceId: 'w',
})

const agents = new Map([
  ['a1', { id: 'a1', name: 'Builder' }],
  ['a2', { id: 'a2', name: 'Reviewer' }],
]) as never

test('projects only the latest readable messages, with the same snapshot as the model', () => {
  const many = Array.from({ length: 400 }, (_, index) => {
    if (index % 13 === 0) return message(`m${String(index)}`, { kind: 'system' }, 'notice')
    if (index % 17 === 0) return message(`m${String(index)}`, { kind: 'user', userId: 'me' }, '  ')
    if (index % 19 === 0)
      return message(`m${String(index)}`, { kind: 'user', userId: 'me' }, 'deleted', {
        deleted: true,
      })
    const sender =
      index % 3 === 0
        ? ({ kind: 'agent', agentId: index % 6 === 0 ? 'missing' : 'a1' } as const)
        : index % 3 === 1
          ? ({ kind: 'user', userId: 'me' } as const)
          : ({ kind: 'user', userId: 'teammate' } as const)
    return message(`m${String(index)}`, sender, `Message ${String(index)} with readable text`)
  })
  let reads = 0
  const counted = new Proxy(many, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) reads += 1
      return Reflect.get(target, prop, receiver)
    },
  })
  const projected = projectShareableMessages(counted as never, agents, 'me')
  const expected = shareableMessages(many, agents, 'me', 'Sam')
  expect(projected.map((entry) => resolveShareableMessage(entry, 'Sam'))).toEqual(expected)
  expect(projected).toHaveLength(50)
  expect(reads).toBeGreaterThan(50)
  expect(reads).toBeLessThan(100)
  expect(projected[0]!.id).toBe(expected[0]!.id)

  // With only valid messages, a reverse scan reads exactly the ones it can offer.
  const allValid = Array.from({ length: 400 }, (_, index) =>
    message(`m${String(index)}`, { kind: 'user', userId: 'me' }, `Message ${String(index)}`)
  )
  let validReads = 0
  const countedValid = new Proxy(allValid, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) validReads += 1
      return Reflect.get(target, prop, receiver)
    },
  })
  expect(projectShareableMessages(countedValid as never, agents, 'me')).toHaveLength(50)
  expect(validReads).toBe(50)

  // The owner's label is applied at read time, so changing it does not alter the projection.
  expect(projected.find((entry) => entry.author === null)).toBeDefined()
  const owner = projected.find((entry) => entry.author === null)!
  expect(resolveShareableMessage(owner, 'Me').author).toBe('Me')
  expect(resolveShareableMessage(owner, 'Sam').author).toBe('Sam')
  expect(projected.find((entry) => entry.author === 'Teammate')!.author).toBe('Teammate')
})

test('clips long message text and preview text the way the dialog shows it', () => {
  const longText = ` ${'x'.repeat(9000)} `
  const messages = [message('m1', { kind: 'user', userId: 'me' }, longText)]
  const [entry] = projectShareableMessages(messages, agents, 'me')
  expect(entry!.text).toHaveLength(8000)
  expect(entry!.description).toBe(`${'x'.repeat(160)}…`)
  const [shown] = shareableMessages(messages, agents, 'me', 'Me')
  expect(entry!.text).toBe(shown!.text)
  expect(guestSnapshot('T', 'Me', [resolveShareableMessage(entry!, 'Me')])).toEqual(
    guestSnapshot('T', 'Me', [shown!])
  )
})

test('a row status matches the model with one expiry parse across every state', () => {
  const base = {
    id: 's',
    allowFeedback: false,
    revokedAt: null,
    firstOpenedAt: null,
    lastOpenedAt: null,
    openCount: 0,
    bound: false,
    createdAt: '2026-12-15T09:00:00.000Z',
  }
  const future = { ...base, expiresAt: '2099-01-01T00:00:00.000Z' }
  const past = { ...base, expiresAt: '2000-01-01T00:00:00.000Z' }
  const invalid = { ...base, expiresAt: 'not-a-date' }
  const cases = [
    future,
    { ...future, firstOpenedAt: '2026-12-15T09:10:00.000Z', openCount: 1 },
    { ...future, firstOpenedAt: '2026-12-15T09:10:00.000Z', openCount: 4 },
    { ...future, revokedAt: '2026-12-15T09:20:00.000Z' },
    past,
    { ...past, firstOpenedAt: '2026-12-15T09:10:00.000Z', openCount: 1 },
    invalid,
  ]
  const now = Date.parse('2026-12-15T10:00:00.000Z')
  for (const share of cases) {
    const status = guestShareRowStatus(share, now)
    expect(status.state).toBe(guestShareState(share, now))
    expect(status.live).toBe(isLiveGuestShare(share, now))
  }
})

const share = (id: string, expiresAt = '2099-01-01T00:00:00.000Z') => ({
  id,
  allowFeedback: false,
  expiresAt,
  revokedAt: null,
  firstOpenedAt: null,
  lastOpenedAt: null,
  openCount: 0,
  bound: false,
  createdAt: '2026-12-15T09:00:00.000Z',
})

test('merging unchanged rows returns the previous list without serializing rows', () => {
  const first = [share('s1'), share('s2')]
  const next = first.map((entry) => ({ ...entry }))
  const stringify = spyOn(JSON, 'stringify')
  try {
    expect(mergeGuestShareRows(first, next)).toBe(first)
    expect(stringify).not.toHaveBeenCalled()
  } finally {
    stringify.mockRestore()
  }
  expect(mergeGuestShareRows('off', next)).toBe(next)
  expect(mergeGuestShareRows(undefined, next)).toBe(next)
  const opened = { ...first[0]!, firstOpenedAt: '2026-12-15T09:10:00.000Z', openCount: 1 }
  const merged = mergeGuestShareRows(first, [opened, { ...first[1]! }])
  expect(merged[0]).toBe(opened)
  expect(merged[1]).toBe(first[1])
  const modelMerged = mergeGuestShares(first, [opened, { ...first[1]! }])
  expect(merged.map(({ id }) => id)).toEqual(modelMerged.map(({ id }) => id))
  // A reordered list keeps row identity by id, as the model merge does.
  const reordered = mergeGuestShareRows(first, [{ ...first[1]! }, { ...first[0]! }])
  expect(reordered[0]).toBe(first[1])
  expect(reordered[1]).toBe(first[0])
})

class MemoryStorage {
  values = new Map<string, string>()
  writes = 0
  getItem(key: string) {
    return this.values.get(key) ?? null
  }
  setItem(key: string, value: string) {
    this.writes += 1
    this.values.set(key, value)
  }
}

test('the optimized key store prunes with the same rules and skips unchanged rewrites', () => {
  const keys = 'adea.guest-share-keys.v1'
  const future = '2099-01-01T00:00:00.000Z'
  const memory = new MemoryStorage()
  const store = createGuestShareKeyStore(memory as unknown as Storage)
  store.set('s1', 'k1', { channelId: 'c1', expiresAt: future })
  store.set('s2', 'k2', { channelId: 'c1', expiresAt: future })
  store.set('s3', 'k3', { channelId: 'c2', expiresAt: future })
  store.set('s4', 'k4', { channelId: 'c2', expiresAt: '2000-01-01T00:00:00.000Z' })
  expect(store.get('s1')).toBe('k1')
  expect(store.get('s4')).toBe('k4')

  // The model keeps the same kept keys and drops the same expired/elsewhere-ended ones.
  const modelMemory = new MemoryStorage()
  const model = guestShareKeys(modelMemory as unknown as Storage)
  for (const [id, key, channelId, expiresAt] of [
    ['s1', 'k1', 'c1', future],
    ['s2', 'k2', 'c1', future],
    ['s3', 'k3', 'c2', future],
    ['s4', 'k4', 'c2', '2000-01-01T00:00:00.000Z'],
  ] as const)
    model.set(id, key, { channelId, expiresAt })

  const listed = [
    share('s2'),
    { ...share('s3'), revokedAt: '2026-12-15T09:20:00.000Z' },
    share('s4', '2000-01-01T00:00:00.000Z'),
  ]
  store.prune('c1', [share('s2')])
  model.prune('c1', [share('s2')])
  expect(store.get('s1')).toBeUndefined()
  expect(store.get('s2')).toBe('k2')
  expect(store.get('s3')).toBe('k3')
  expect(store.get('s4')).toBeUndefined()
  expect(JSON.parse(memory.getItem(keys)!)).toEqual(JSON.parse(modelMemory.getItem(keys)!))

  // A legacy bare key not in the list's channel stays; one shown as ended goes.
  const legacy = new MemoryStorage()
  legacy.setItem(keys, JSON.stringify({ old1: 'k1', old2: 'k2' }))
  const legacyStore = createGuestShareKeyStore(legacy as unknown as Storage)
  legacyStore.prune('c1', [{ ...share('old1'), revokedAt: '2026-12-15T09:20:00.000Z' }])
  expect(legacyStore.get('old1')).toBeUndefined()
  expect(legacyStore.get('old2')).toBe('k2')

  // Pruning an unchanged list again parses nothing and writes nothing.
  const readsBefore = memory.writes
  const parse = spyOn(Date, 'parse')
  try {
    store.prune('c1', [share('s2')])
    expect(parse).not.toHaveBeenCalled()
    expect(memory.writes).toBe(readsBefore)
  } finally {
    parse.mockRestore()
  }

  // A write from another tab is seen on the next read.
  memory.setItem(keys, JSON.stringify({ s9: { key: 'k9', channelId: 'c9', expiresAt: future } }))
  expect(store.get('s9')).toBe('k9')
  expect(store.get('s2')).toBeUndefined()
  expect(guestSharesMayChange(listed)).toBe(true)
  expect(guestSharesMayChange([share('s2', '2000-01-01T00:00:00.000Z')])).toBe(false)
})

test('typing the owner name keeps the message rows and does not rescan messages', async () => {
  const { GuestShareDialog } = await import('../../src/guest-share-dialog')
  const rows = Array.from({ length: 300 }, (_, index) =>
    message(
      `m${String(index)}`,
      index % 2 === 0 ? { kind: 'user', userId: 'me' } : { kind: 'agent', agentId: 'a1' },
      `Readable message ${String(index)}`
    )
  )
  let reads = 0
  const counted = new Proxy(rows, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) reads += 1
      return Reflect.get(target, prop, receiver)
    },
  })
  const client = {
    async relayJson<T>(): Promise<T> {
      return { shares: [] } as T
    },
  }
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <GuestShareDialog
        client={client}
        workspaceId="w"
        channelId="c"
        title="Large"
        messages={counted as never}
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
  const newLink = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent?.trim() === 'New guest link'
  )!
  newLink.click()
  await settle()
  const group = document.querySelector('[role="group"][aria-label="Messages to show"]')!
  const boxes = group.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
  expect(boxes).toHaveLength(50)
  const firstBox = boxes[0]!
  const firstNameLabel = firstBox
    .closest('[data-slot="checkbox"]')
    ?.querySelector('label')?.textContent
  expect(firstNameLabel?.startsWith('Me · ')).toBe(true)

  reads = 0
  const name = document.querySelector<HTMLInputElement>('input[name="guest-share-shared-by"]')!
  name.value = 'Sam'
  name.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  expect(reads).toBe(0)
  expect(
    document.querySelectorAll<HTMLInputElement>(
      '[role="group"][aria-label="Messages to show"] input[type="checkbox"]'
    )[0]
  ).toBe(firstBox)
  expect(firstNameLabel).not.toContain('Sam')
  expect(firstBox.closest('[data-slot="checkbox"]')?.querySelector('label')?.textContent).toMatch(
    /^Sam · /
  )
  expect(document.body.textContent).toContain('Sam')
})
