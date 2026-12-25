import { expect, test } from 'bun:test'
import { createComposerSubmissionIdentity } from '../../src/composer-submission-identity'

test('an interrupted or repeated unchanged save retries the same canonical key', () => {
  let generated = 0
  const identity = createComposerSubmissionIdentity(() => `key-${++generated}`)
  const input = {
    channelId: 'topic',
    bodyText: 'Question',
    artifactIds: ['artifact'],
    mentions: [],
  }
  expect(identity.key(input)).toBe('key-1')
  expect(identity.key({ ...input, artifactIds: ['artifact'] })).toBe('key-1')
  expect(generated).toBe(1)
  identity.reset('topic')
  expect(identity.key(input)).toBe('key-2')
})

test('a changed topic, body, attachment or mention is a distinct submission', () => {
  let generated = 0
  const identity = createComposerSubmissionIdentity(() => `key-${++generated}`)
  const input = {
    channelId: 'topic',
    bodyText: 'Question',
    artifactIds: ['artifact'],
    mentions: [],
  }
  expect(identity.key(input)).toBe('key-1')
  expect(identity.key({ ...input, channelId: 'other' })).toBe('key-2')
  expect(identity.key({ ...input, bodyText: 'New question' })).toBe('key-3')
  expect(identity.key({ ...input, artifactIds: [] })).toBe('key-4')
  expect(identity.key({ ...input, mentions: [{ kind: 'agent', id: 'lead' }] })).toBe('key-5')
})

test('changed requested-role choice creates a new save key while unchanged choice retries', () => {
  let generated = 0
  const identity = createComposerSubmissionIdentity(() => `key-${++generated}`)
  const input = {
    channelId: 'lead-topic',
    bodyText: 'Question',
    artifactIds: [],
    mentions: [],
    submissionContext: 'lead-a-child-b',
  }
  expect(identity.key(input)).toBe('key-1')
  expect(identity.key({ ...input })).toBe('key-1')
  expect(identity.key({ ...input, submissionContext: 'lead-c-child-b' })).toBe('key-2')
})

/** Each load of the page starts the module afresh. */
const load = (page: string): Promise<typeof import('../../src/composer-submission-identity')> =>
  import(`../../src/composer-submission-identity?${page}`)

test('a message on its way when the window reloads is still the same message after it', async () => {
  const kept = new Map<string, string>()
  const before = globalThis.sessionStorage
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => void kept.set(key, value),
    },
  })
  try {
    const first = await load('first-page')
    const input = { channelId: 'topic', bodyText: 'A private plan', artifactIds: [], mentions: [] }
    const key = first.submissionIdentity.key(input)
    // The run it may have joined is asked again after the reload, also once that run has ended.
    const attempt = { choices: '{}', unsure: { dispatchId: 'run', messageId: 'question' } }
    first.leadAttempts.set(key, attempt)
    // The person's words are not copied to this storage: the web app keeps drafts sealed.
    expect([...kept.values()].join()).not.toContain('private')

    const second = await load('second-page')
    expect(second.submissionIdentity.key(input)).toBe(key)
    expect(second.leadAttempts.get(key)).toEqual(attempt)
    second.submissionIdentity.reset('topic', key)
    second.leadAttempts.settle(key)

    const third = await load('third-page')
    expect(third.submissionIdentity.key(input)).not.toBe(key)
    expect(third.leadAttempts.get(key)).toBeUndefined()
  } finally {
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: before })
  }
})

const memory = (kept = new Map<string, string>()) => ({
  getItem: (key: string) => kept.get(key) ?? null,
  setItem: (key: string, value: string) => void kept.set(key, value),
  removeItem: (key: string) => void kept.delete(key),
  key: (index: number) => [...kept.keys()][index] ?? null,
  get length() {
    return kept.size
  },
  kept,
})

test('what is kept for a resend goes with the account it belongs to', async () => {
  const session = memory()
  const local = memory()
  const before = [globalThis.sessionStorage, globalThis.localStorage]
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: session })
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: local })
  try {
    const { adoptAccountStorage, signOutAccountStorage } = await import('../../src/account-storage')
    adoptAccountStorage('user-1')
    const page = await load('signed-in')
    const input = { channelId: 'topic-1', bodyText: 'Hello', artifactIds: [], mentions: [] }
    const key = page.submissionIdentity.key(input)
    page.leadAttempts.set(key, { choices: '{}', as: 'turn' })
    expect((await load('same-person')).leadAttempts.get(key)).toBeDefined()

    const left = session.kept.get('adea.unacknowledged-sends.v1')!
    expect(left).toContain(key)
    signOutAccountStorage()
    await Promise.resolve()
    expect([...session.kept.values()].join()).not.toContain(key)
    expect(page.leadAttempts.get(key)).toBeUndefined()

    // Signed out in another window, and someone else signed in, before this one is loaded again.
    session.kept.set('adea.unacknowledged-sends.v1', left)
    adoptAccountStorage('user-2')
    expect((await load('someone-else')).leadAttempts.get(key)).toBeUndefined()
    expect([...session.kept.values()].join()).not.toContain(key)
  } finally {
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: before[0] })
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: before[1] })
  }
})
