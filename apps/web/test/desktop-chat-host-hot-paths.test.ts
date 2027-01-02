// Operation bounds for the desktop chat host's hot paths: render lookups, scope checks,
// cross-window draft mirror reads/writes and reading-position retention.
import { describe, expect, test } from 'bun:test'

import type { ChatConversation, ChatDraftValue } from '@adea-ai/dev-view/chat/model'
import { createUnavailableDevRuntimeService } from '@adea-ai/dev-view/platform'
import type { RuntimeSession, Scope } from '@adea-ai/types/dev-runtime'

import { chatDraftScopeKey } from '../../../packages/dev-view/src/chat/draft'
import { createDesktopChatModelHost, MAX_MIRRORED_DRAFTS } from '../src/lib/desktop-chat-host'

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const OTHER_SCOPE: Scope = {
  ...SCOPE,
  workspaceId: '00000000-0000-4000-8000-000000000012',
}
const SESSION_ID = '00000000-0000-4000-8000-000000000010'
const observedAt = '2026-12-16T10:00:00.000Z'
const DRAFT_STORAGE_PREFIX = 'adea:dev-chat-draft:v1:'
const MAX_MIRRORED_DRAFT_CHARS = 256_000
const VALID_BLOCKS = [
  { id: 'paste-1', seq: 1, lines: 2, content: 'private one\nprivate two' },
  { id: 'paste-2', seq: 2, lines: 3, content: 'one\ntwo\nthree' },
]

const session = (id: string, scope: Scope, generation = 1): RuntimeSession => ({
  id,
  scope,
  projectId: 'project-1',
  repoId: 'repo-1',
  worktreeId: 'worktree-1',
  lifecycle: 'active',
  archived: false,
  projection: 'structured',
  generation,
  version: 1,
})

type OperationCounts = {
  jsonParse: number
  jsonStringify: number
  encode: number
  arrayCalls: number
  arrayAllocs: number
  arrayVisits: number
}

type StorageCounts = {
  getItem: number
  setItem: number
  removeItem: number
  key: number
  length: number
}

const ARRAY_METHODS = [
  'map',
  'filter',
  'reduce',
  'every',
  'some',
  'find',
  'sort',
  'slice',
  'join',
] as const
type ArrayMethodName = (typeof ARRAY_METHODS)[number]
type ArrayMethod = (this: unknown[], callback: unknown, ...rest: unknown[]) => unknown
type Callback = (this: unknown, ...args: unknown[]) => unknown

function countOperations<T>(run: () => T): { value: T; counts: OperationCounts } {
  const counts: OperationCounts = {
    jsonParse: 0,
    jsonStringify: 0,
    encode: 0,
    arrayCalls: 0,
    arrayAllocs: 0,
    arrayVisits: 0,
  }
  const jsonParse = JSON.parse
  const jsonStringify = JSON.stringify
  const encode = encodeURIComponent
  JSON.parse = function (...args: Parameters<typeof JSON.parse>) {
    counts.jsonParse += 1
    return jsonParse.apply(this, args)
  } as typeof JSON.parse
  JSON.stringify = function (...args: Parameters<typeof JSON.stringify>) {
    counts.jsonStringify += 1
    return jsonStringify.apply(this, args)
  } as typeof JSON.stringify
  globalThis.encodeURIComponent = function (...args: Parameters<typeof encodeURIComponent>) {
    counts.encode += 1
    return encode.apply(this, args)
  }
  const originals = new Map<ArrayMethodName, ArrayMethod>()
  for (const name of ARRAY_METHODS) {
    const original = Array.prototype[name] as unknown as ArrayMethod
    originals.set(name, original)
    ;(Array.prototype as unknown as Record<string, ArrayMethod>)[name] = function (
      this: unknown[],
      callback: unknown,
      ...rest: unknown[]
    ) {
      counts.arrayCalls += 1
      if (name === 'map' || name === 'filter') counts.arrayAllocs += 1
      if (typeof callback !== 'function') return original.call(this, callback, ...rest)
      const wrapped: Callback = function (...args: unknown[]) {
        counts.arrayVisits += 1
        return callback.apply(this, args)
      }
      return original.call(this, wrapped, ...rest)
    }
  }
  try {
    return { value: run(), counts }
  } finally {
    JSON.parse = jsonParse
    JSON.stringify = jsonStringify
    globalThis.encodeURIComponent = encode
    for (const name of ARRAY_METHODS)
      (Array.prototype as unknown as Record<string, ArrayMethod>)[name] = originals.get(name)!
  }
}

function countingStorage(entries: readonly (readonly [string, string])[]) {
  const counts: StorageCounts = { getItem: 0, setItem: 0, removeItem: 0, key: 0, length: 0 }
  const items = new Map(entries)
  const keys = entries.map(([key]) => key)
  const storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'> = {
    get length() {
      counts.length += 1
      return items.size
    },
    key(index) {
      counts.key += 1
      return keys[index] ?? null
    },
    getItem(key) {
      counts.getItem += 1
      return items.get(key) ?? null
    },
    setItem(key, value) {
      counts.setItem += 1
      if (!items.has(key)) keys.push(key)
      items.set(key, value)
    },
    removeItem(key) {
      counts.removeItem += 1
      if (!items.delete(key)) return
      const index = keys.indexOf(key)
      if (index >= 0) keys.splice(index, 1)
    },
  }
  return { counts, items, keys, storage }
}

function draftWindow(
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>,
  signal?: AbortSignal
) {
  const listeners: Array<
    (event: Readonly<{ key: string | null; newValue: string | null }>) => void
  > = []
  return {
    listeners,
    draftSync: {
      storage,
      events: {
        addEventListener(
          _type: 'storage',
          listener: (event: Readonly<{ key: string | null; newValue: string | null }>) => void,
          options?: Readonly<{ signal?: AbortSignal | undefined }>
        ) {
          if (options?.signal?.aborted) return
          listeners.push(listener)
          options?.signal?.addEventListener('abort', () => {
            const index = listeners.indexOf(listener)
            if (index >= 0) listeners.splice(index, 1)
          })
        },
      },
      signal,
    },
  }
}

function runtimeFor(scope: Scope, sessions: readonly RuntimeSession[]) {
  return {
    ...createUnavailableDevRuntimeService(),
    execute: async (command: { operation: string }) => {
      const value =
        command.operation === 'dev.project.list'
          ? {
              items: [
                {
                  id: 'project-1',
                  scope,
                  repoIds: ['repo-1'],
                  lifecycle: 'ready',
                  version: 1,
                },
              ],
              observedAt,
            }
          : command.operation === 'dev.session.list'
            ? {
                items: sessions.map((entry) => ({ ...entry, scope })),
                observedAt,
              }
            : { items: [], observedAt }
      return {
        schemaVersion: 1,
        operation: command.operation,
        requestId: 'request-1',
        ok: true,
        value,
        observedAt,
      } as never
    },
  }
}

function mirrorKey(scope: Scope, runtimeSessionId: string): string {
  const prefix = `${DRAFT_STORAGE_PREFIX}${[scope.accountId, scope.workspaceId, scope.runtimeNodeId]
    .map(encodeURIComponent)
    .join('/')}/`
  return `${prefix}${encodeURIComponent(runtimeSessionId)}`
}

function mirrorRaw(
  generation: number,
  at: number,
  text: string,
  blocks: readonly unknown[] = VALID_BLOCKS
): string {
  return JSON.stringify({ generation, at, text, blocks })
}

function conversationFor(
  scope: Scope,
  runtimeSessionId: string,
  generation: number,
  draft: string,
  draftBlocks: ChatDraftValue['blocks']
): ChatConversation {
  return {
    runtimeSessionId,
    scope,
    projectId: 'project-1',
    repoId: 'repo-1',
    worktreeId: 'worktree-1',
    title: 'Chat',
    status: 'active',
    archived: false,
    projection: 'structured',
    generation,
    version: 1,
    draft,
    draftBlocks,
    events: [],
    retention: { complete: true },
  }
}

async function loadedHost(
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>,
  sessions: readonly RuntimeSession[],
  scope: Scope = SCOPE
) {
  const window = draftWindow(storage)
  const host = createDesktopChatModelHost(runtimeFor(scope, sessions), {
    draftSync: window.draftSync,
  })
  const model = host.get(scope)
  await model.list()
  return { host, model, window }
}

const writeIdentity = (runtimeSessionId: string, generation = 1, scope: Scope = SCOPE) => ({
  runtimeSessionId,
  generation,
  scopeKey: chatDraftScopeKey(scope),
})

const readingIdentity = (runtimeSessionId: string, generation = 1) => ({
  runtimeSessionId,
  generation,
})

describe('desktop chat host hot paths', () => {
  test('an unchanged valid mirror restores with no array copies or mirror rewrite', async () => {
    const text = 'draft [ Paste #1 · 2 lines ] [ Paste #2 · 3 lines ]'
    const raw = mirrorRaw(1, 10, text)
    const store = countingStorage([[mirrorKey(SCOPE, SESSION_ID), raw]])
    const { host } = await loadedHost(store.storage, [session(SESSION_ID, SCOPE)])
    const conversation = conversationFor(SCOPE, SESSION_ID, 1, text, VALID_BLOCKS)

    const { value, counts } = countOperations(() => host.restoreDraft(SCOPE, conversation))
    expect(value).toBe(conversation)
    expect(counts.jsonParse).toBe(1)
    expect(counts.encode).toBe(4)
    expect(counts.arrayCalls).toBe(0)
    expect(counts.arrayAllocs).toBe(0)
    expect(store.counts).toMatchObject({ getItem: 1, setItem: 0, removeItem: 0, key: 0 })
  })

  test('unrelated storage events stay allocation-free and only matching drafts parse', async () => {
    const text = 'draft [ Paste #1 · 2 lines ] [ Paste #2 · 3 lines ]'
    const raw = mirrorRaw(1, 10, text)
    const store = countingStorage([[mirrorKey(SCOPE, SESSION_ID), raw]])
    const { model, window } = await loadedHost(store.storage, [session(SESSION_ID, SCOPE)])
    model.setDraft(SESSION_ID, { text, blocks: VALID_BLOCKS })
    const listener = window.listeners[0]!
    // Warm the active scope's encoded prefix once.
    listener({ key: 'other:key', newValue: 'x' })

    const unrelated = countOperations(() => {
      for (let index = 0; index < 200; index += 1)
        listener({ key: `other:key:${index}`, newValue: 'value' })
    })
    expect(unrelated.counts).toEqual({
      jsonParse: 0,
      jsonStringify: 0,
      encode: 0,
      arrayCalls: 0,
      arrayAllocs: 0,
      arrayVisits: 0,
    })

    const key = mirrorKey(SCOPE, SESSION_ID)
    const matching = countOperations(() => {
      listener({ key, newValue: raw })
    })
    expect(matching.counts.jsonParse).toBe(1)
    expect(matching.counts.encode).toBe(0)
    // The model projects the conversation on switchTo; the host adds no array copies here.
    expect(matching.counts.arrayCalls).toBeLessThanOrEqual(12)
  })

  test('repeated draft writes reuse the scope prefix and never read the existing mirror', async () => {
    const store = countingStorage(
      Array.from({ length: 24 }, (_, index) => [`adea:settings:${index}`, 'value'] as const)
    )
    const { host, model } = await loadedHost(store.storage, [session(SESSION_ID, SCOPE)])
    const identity = writeIdentity(SESSION_ID)
    host.setDraft(SCOPE, identity, { text: 'first draft', blocks: [] })
    expect(model.draftRevision(SESSION_ID)).toBe(1)
    for (const key of Object.keys(store.counts)) store.counts[key as keyof StorageCounts] = 0

    const { counts } = countOperations(() => {
      host.setDraft(SCOPE, identity, { text: 'second draft', blocks: [] })
    })
    expect(model.draftRevision(SESSION_ID)).toBe(2)
    expect(counts.jsonStringify).toBe(1)
    expect(counts.jsonParse).toBe(0)
    expect(counts.encode).toBe(1)
    expect(store.counts.getItem).toBe(0)
    expect(store.counts.key).toBe(0)
    expect(store.counts.setItem).toBe(1)
    expect(store.counts.removeItem).toBe(0)
    expect(store.counts.length).toBeLessThanOrEqual(2)
  })

  test('the first write on a new session prunes in one key scan without reparsing itself', async () => {
    const entries: [string, string][] = []
    for (let index = 0; index < MAX_MIRRORED_DRAFTS; index += 1) {
      const id = `00000000-0000-4000-8000-${String(200 + index).padStart(12, '0')}`
      entries.push([
        mirrorKey(SCOPE, id),
        index === 0 ? 'not-json' : mirrorRaw(1, 100 + index, `mirror ${index}`, []),
      ])
    }
    const unrelated = Array.from(
      { length: 20 },
      (_, index) => [`adea:settings:${index}`, 'value'] as const
    )
    const store = countingStorage([...entries, ...unrelated])
    const sessions = Array.from({ length: MAX_MIRRORED_DRAFTS + 1 }, (_, index) =>
      session(`00000000-0000-4000-8000-${String(200 + index).padStart(12, '0')}`, SCOPE)
    )
    const { host } = await loadedHost(store.storage, sessions)
    const newSession = sessions[MAX_MIRRORED_DRAFTS]!
    const totalKeys = entries.length + unrelated.length

    const { counts } = countOperations(() => {
      host.setDraft(SCOPE, writeIdentity(newSession.id), { text: 'brand new', blocks: [] })
    })
    expect(counts.jsonStringify).toBe(1)
    expect(counts.jsonParse).toBe(MAX_MIRRORED_DRAFTS)
    expect(store.counts.getItem).toBe(MAX_MIRRORED_DRAFTS)
    expect(store.counts.key).toBe(totalKeys + 1)
    expect(store.counts.setItem).toBe(1)
    expect(store.counts.removeItem).toBe(1)
    expect(store.counts.length).toBeLessThanOrEqual(3)
    expect(store.items.has(mirrorKey(SCOPE, sessions[0]!.id))).toBe(false)
    expect(store.items.has(mirrorKey(SCOPE, newSession.id))).toBe(true)
    expect(store.items.has(mirrorKey(SCOPE, sessions[1]!.id))).toBe(true)
  })

  test('reading positions refresh recency on update and keep generations separate', async () => {
    const { host } = await loadedHost(countingStorage([]).storage, [session(SESSION_ID, SCOPE)])
    for (let index = 0; index < 100; index += 1)
      host.setReadingPosition(SCOPE, readingIdentity(`session-${index}`), {
        top: index,
        following: false,
      })
    host.setReadingPosition(SCOPE, readingIdentity('session-0'), { top: 900, following: true })
    host.setReadingPosition(SCOPE, readingIdentity('session-0', 2), {
      top: 42,
      following: false,
    })
    host.setReadingPosition(SCOPE, readingIdentity('session-100'), {
      top: 100,
      following: false,
    })

    expect(host.readingPosition(SCOPE, readingIdentity('session-1'))).toBeUndefined()
    expect(host.readingPosition(SCOPE, readingIdentity('session-0'))).toEqual({
      top: 900,
      following: true,
    })
    expect(host.readingPosition(SCOPE, readingIdentity('session-0', 2))).toEqual({
      top: 42,
      following: false,
    })
    expect(host.readingPosition(SCOPE, readingIdentity('session-100'))).toEqual({
      top: 100,
      following: false,
    })
    host.get(OTHER_SCOPE)
    expect(host.readingPosition(SCOPE, readingIdentity('session-0'))).toBeUndefined()
  })

  test('malformed paste blocks are filtered on restore and oversized drafts are not mirrored', async () => {
    const id = SESSION_ID
    const raw = JSON.stringify({
      generation: 1,
      at: 5,
      text: 'kept [ Paste #1 · 2 lines ] [ Paste #2 · 3 lines ]',
      blocks: [
        VALID_BLOCKS[0],
        { id: '../escape', seq: 9, lines: 1, content: 'secret' },
        { id: 'paste-2', seq: 0, lines: 1, content: 'secret' },
        { id: 'paste-3', seq: 3, lines: 1, content: 42 },
        VALID_BLOCKS[1],
      ],
    })
    const store = countingStorage([[mirrorKey(SCOPE, id), raw]])
    const { host, model } = await loadedHost(store.storage, [session(id, SCOPE)])
    const conversation = conversationFor(SCOPE, id, 1, '', [])
    const restored = host.restoreDraft(SCOPE, conversation)
    expect(restored.draft).toBe('kept [ Paste #1 · 2 lines ] [ Paste #2 · 3 lines ]')
    expect(restored.draftBlocks).toEqual(VALID_BLOCKS)
    expect(restored.draftBlocks).not.toBe(VALID_BLOCKS)

    const identity = writeIdentity(id)
    host.setDraft(SCOPE, identity, { text: 'small', blocks: [] })
    expect(store.items.has(mirrorKey(SCOPE, id))).toBe(true)
    const oversized = `oversized\n${'s'.repeat(MAX_MIRRORED_DRAFT_CHARS)}`
    host.setDraft(SCOPE, identity, { text: oversized, blocks: [] })
    expect(model.switchTo(id).draft).toBe(oversized)
    expect(store.items.has(mirrorKey(SCOPE, id))).toBe(false)
    expect([...store.items.values()].some((value) => value.includes('oversized'))).toBe(false)
  })

  test('the draft mirror key percent-encodes scope and session identifiers', async () => {
    const scope: Scope = {
      accountId: 'account/with space',
      workspaceId: 'workspace?query',
      runtimeNodeId: 'node%2Fvalue',
    }
    const store = countingStorage([])
    const { host } = await loadedHost(store.storage, [session(SESSION_ID, scope)], scope)
    host.setDraft(scope, writeIdentity(SESSION_ID, 1, scope), { text: 'kept', blocks: [] })
    const expected = `adea:dev-chat-draft:v1:${encodeURIComponent(scope.accountId)}/${encodeURIComponent(
      scope.workspaceId
    )}/${encodeURIComponent(scope.runtimeNodeId)}/${encodeURIComponent(SESSION_ID)}`
    expect(store.items.has(expected)).toBe(true)
    expect(store.items.has(mirrorKey(scope, SESSION_ID))).toBe(true)
  })
})
