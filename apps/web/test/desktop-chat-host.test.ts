import { describe, expect, test } from 'bun:test'

import type { RuntimeSession, Scope } from '@adea-ai/types/dev-runtime'
import { createUnavailableDevRuntimeService } from '@adea-ai/dev-view/platform'
import {
  createDesktopChatModelHost,
  createDesktopChatLifecycleFence,
  createDesktopChatDraftChangeHandler,
  MAX_MIRRORED_DRAFTS,
} from '../src/lib/desktop-chat-host'
import {
  chatDraftScopeKey,
  submitChatDraftSnapshot,
} from '../../../packages/dev-view/src/chat/draft'

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

const OTHER_SCOPE: Scope = {
  ...SCOPE,
  accountId: '00000000-0000-4000-8000-000000000011',
}
const DRAFT_SCOPE_KEY = chatDraftScopeKey(SCOPE)

const OTHER_WORKSPACE_SCOPE: Scope = {
  ...SCOPE,
  workspaceId: '00000000-0000-4000-8000-000000000012',
}

function session(scope: Scope): RuntimeSession {
  return {
    id: '00000000-0000-4000-8000-000000000010',
    scope,
    projectId: 'project-1',
    repoId: 'repo-1',
    worktreeId: 'worktree-1',
    lifecycle: 'active',
    archived: false,
    projection: 'structured',
    generation: 1,
    version: 1,
  }
}

describe('desktop chat host', () => {
  test('keeps one model per exact scope and rejects late writes from an old scope', async () => {
    const unavailable = createUnavailableDevRuntimeService()
    const runtime = {
      ...unavailable,
      execute: async (command: { operation: string }) => {
        const value =
          command.operation === 'dev.project.list'
            ? {
                items: [
                  {
                    id: 'project-1',
                    scope: SCOPE,
                    repoIds: ['repo-1'],
                    lifecycle: 'ready',
                    version: 1,
                  },
                ],
                observedAt: '2026-09-22T10:00:00.000Z',
              }
            : command.operation === 'dev.session.list'
              ? { items: [session(SCOPE)], observedAt: '2026-09-22T10:00:00.000Z' }
              : { items: [], observedAt: '2026-09-22T10:00:00.000Z' }
        return {
          schemaVersion: 1,
          operation: command.operation,
          requestId: 'request-1',
          ok: true,
          value,
          observedAt: '2026-09-22T10:00:00.000Z',
        } as never
      },
    }
    const host = createDesktopChatModelHost(runtime)
    const lifecycle = createDesktopChatLifecycleFence()
    const request = lifecycle.begin()
    const model = host.get(SCOPE)
    await model.list()
    const conversation = model.project().conversations[0]
    expect(conversation).toBeDefined()
    if (!conversation) return

    expect(host.get(SCOPE)).toBe(model)
    const pasteBlock = {
      id: 'paste-1',
      seq: 1,
      lines: 2,
      content: 'private line one\nprivate line two',
    }
    let ownerProjection: typeof conversation | undefined
    const onDraftChange = createDesktopChatDraftChangeHandler({
      scope: SCOPE,
      modelHost: host,
      lifecycle,
      request,
      onConversationChange: (next) => {
        ownerProjection = next
      },
    })
    onDraftChange(
      { text: 'unfinished [ Paste #1 · 2 lines ] draft', blocks: [pasteBlock] },
      {
        runtimeSessionId: conversation.runtimeSessionId,
        generation: conversation.generation,
        scopeKey: DRAFT_SCOPE_KEY,
      }
    )
    expect(host.draftRevision(SCOPE, conversation.runtimeSessionId)).toBe(1)
    expect(ownerProjection?.draft).toBe('unfinished [ Paste #1 · 2 lines ] draft')
    expect(ownerProjection).toMatchObject({
      draft: 'unfinished [ Paste #1 · 2 lines ] draft',
      draftBlocks: [pasteBlock],
    })
    onDraftChange(
      { text: 'cross-scope [ Paste #1 · 2 lines ] write', blocks: [pasteBlock] },
      {
        runtimeSessionId: conversation.runtimeSessionId,
        generation: conversation.generation,
        scopeKey: chatDraftScopeKey(OTHER_SCOPE),
      }
    )
    expect(host.draftRevision(SCOPE, conversation.runtimeSessionId)).toBe(1)
    expect(ownerProjection?.draft).toBe('unfinished [ Paste #1 · 2 lines ] draft')

    const identity = {
      runtimeSessionId: conversation.runtimeSessionId,
      generation: conversation.generation,
      scopeKey: DRAFT_SCOPE_KEY,
    }
    const submittedDraft = {
      text: 'unfinished [ Paste #1 · 2 lines ] draft',
      blocks: [pasteBlock],
    }
    let localRevision = 0
    let releaseDelivery!: () => void
    const delivery = new Promise<void>((resolve) => {
      releaseDelivery = resolve
    })
    const staleCompletion = submitChatDraftSnapshot({
      draft: submittedDraft,
      submitted: {
        identity,
        hostRevision: 1,
        localRevision,
      },
      current: () => ({
        identity: {
          runtimeSessionId: ownerProjection!.runtimeSessionId,
          generation: ownerProjection!.generation,
          scopeKey: DRAFT_SCOPE_KEY,
        },
        hostRevision: host.draftRevision(SCOPE, conversation.runtimeSessionId),
        localRevision,
      }),
      deliver: async (prompt) => {
        expect(prompt).toContain('private line one\nprivate line two')
        await delivery
      },
      clear: () => onDraftChange({ text: '', blocks: [] }, identity, 1),
    })
    localRevision += 1
    onDraftChange({ text: 'newer [ Paste #1 · 2 lines ] edit', blocks: [pasteBlock] }, identity)
    releaseDelivery()
    await staleCompletion
    expect(ownerProjection).toMatchObject({
      draft: 'newer [ Paste #1 · 2 lines ] edit',
      draftBlocks: [pasteBlock],
    })

    const failedDraft = ownerProjection!
    await expect(
      submitChatDraftSnapshot({
        draft: { text: failedDraft.draft, blocks: failedDraft.draftBlocks },
        submitted: {
          identity,
          hostRevision: host.draftRevision(SCOPE, conversation.runtimeSessionId),
          localRevision,
        },
        current: () => ({
          identity,
          hostRevision: host.draftRevision(SCOPE, conversation.runtimeSessionId),
          localRevision,
        }),
        deliver: async () => {
          throw new Error('transport refused draft')
        },
        clear: () => onDraftChange({ text: '', blocks: [] }, identity),
      })
    ).rejects.toThrow('transport refused draft')
    expect(ownerProjection).toMatchObject({
      draft: 'newer [ Paste #1 · 2 lines ] edit',
      draftBlocks: [pasteBlock],
    })

    // A direct canonical model writer advances the same revision authority.
    expect(model.setDraft(conversation.runtimeSessionId, 'direct canonical draft')?.draft).toBe(
      'direct canonical draft'
    )
    expect(model.project().conversations[0]?.draftBlocks).toEqual([])
    expect(host.draftRevision(SCOPE, conversation.runtimeSessionId)).toBe(3)

    // A deferred send from the old composer cannot overwrite a newer draft.
    expect(
      host.setDraft(
        SCOPE,
        {
          runtimeSessionId: conversation.runtimeSessionId,
          generation: conversation.generation,
          scopeKey: DRAFT_SCOPE_KEY,
        },
        'late clear',
        1
      )
    ).toBeUndefined()
    expect(model.project().conversations[0]?.draft).toBe('direct canonical draft')
    expect(
      host.setDraft(
        SCOPE,
        {
          runtimeSessionId: conversation.runtimeSessionId,
          generation: conversation.generation + 1,
          scopeKey: DRAFT_SCOPE_KEY,
        },
        'late old-generation write'
      )
    ).toBeUndefined()

    host.get(OTHER_SCOPE)
    expect(
      host.setDraft(
        SCOPE,
        {
          runtimeSessionId: conversation.runtimeSessionId,
          generation: conversation.generation,
          scopeKey: DRAFT_SCOPE_KEY,
        },
        'late cross-account write'
      )
    ).toBeUndefined()
    expect(host.get(OTHER_SCOPE)).not.toBe(model)
    expect(host.get(OTHER_WORKSPACE_SCOPE)).not.toBe(model)
  })

  test('invalidates late attachment continuations after unmount or a newer load', () => {
    const fence = createDesktopChatLifecycleFence()
    const first = fence.begin()
    expect(fence.isCurrent(first)).toBe(true)

    fence.invalidate()
    expect(fence.isCurrent(first)).toBe(false)

    const second = fence.begin()
    expect(fence.isCurrent(second)).toBe(true)
    const third = fence.begin()
    expect(fence.isCurrent(second)).toBe(false)
    expect(fence.isCurrent(third)).toBe(true)
  })
})

describe('desktop Chat reading position', () => {
  test('bounds the cache and rejects invalid offsets', () => {
    const host = createDesktopChatModelHost(createUnavailableDevRuntimeService())
    host.get(SCOPE)
    const identity = { runtimeSessionId: 'invalid', generation: 1 }
    for (const top of [-1, Infinity, NaN])
      host.setReadingPosition(SCOPE, identity, { top, following: false })
    expect(host.readingPosition(SCOPE, identity)).toBeUndefined()
    for (let index = 0; index < 101; index += 1)
      host.setReadingPosition(
        SCOPE,
        { runtimeSessionId: `session-${index}`, generation: 1 },
        {
          top: index,
          following: false,
        }
      )
    expect(
      host.readingPosition(SCOPE, { runtimeSessionId: 'session-0', generation: 1 })
    ).toBeUndefined()
    expect(host.readingPosition(SCOPE, { runtimeSessionId: 'session-100', generation: 1 })).toEqual(
      {
        top: 100,
        following: false,
      }
    )
  })

  test('retains per-session positions only within the active authenticated scope', () => {
    const host = createDesktopChatModelHost(createUnavailableDevRuntimeService())
    host.get(SCOPE)
    const first = { runtimeSessionId: 'session-first', generation: 1 }
    const second = { runtimeSessionId: 'session-second', generation: 1 }
    host.setReadingPosition(SCOPE, first, { top: 240, following: false })
    host.setReadingPosition(SCOPE, second, { top: 80, following: true })
    expect(host.readingPosition(SCOPE, first)).toEqual({ top: 240, following: false })
    expect(host.readingPosition(SCOPE, second)).toEqual({ top: 80, following: true })
    expect(host.readingPosition(SCOPE, { ...first, generation: 2 })).toBeUndefined()
    host.get(OTHER_WORKSPACE_SCOPE)
    expect(host.readingPosition(SCOPE, first)).toBeUndefined()
    host.setReadingPosition(SCOPE, first, { top: 900, following: false })
    expect(host.readingPosition(OTHER_WORKSPACE_SCOPE, first)).toBeUndefined()
    host.get(SCOPE)
    expect(host.readingPosition(SCOPE, first)).toBeUndefined()
  })
})

describe('desktop chat host initial model', () => {
  test('hands the initial model hook to the conversation model it activates', async () => {
    const operations: string[] = []
    const runtime = {
      ...createUnavailableDevRuntimeService(),
      execute: async (command: { operation: string }) => {
        operations.push(command.operation)
        const value =
          command.operation === 'dev.project.list'
            ? {
                items: [
                  {
                    id: 'project-1',
                    scope: SCOPE,
                    repoIds: ['repo-1'],
                    lifecycle: 'ready',
                    version: 1,
                  },
                ],
                observedAt: '2026-09-22T10:00:00.000Z',
              }
            : { items: [], observedAt: '2026-09-22T10:00:00.000Z' }
        return {
          schemaVersion: 1,
          operation: command.operation,
          requestId: 'request-1',
          ok: true,
          value,
          observedAt: '2026-09-22T10:00:00.000Z',
        } as never
      },
    }
    const host = createDesktopChatModelHost(runtime as never, {
      initialModel: () => ({ kind: 'blocked', message: 'Default model is not ready.' }),
    })
    await host.get(SCOPE).list()
    await expect(
      host.get(SCOPE).create({
        projectId: 'project-1',
        repoId: 'repo-1',
        worktreeId: 'worktree-1',
        agentProfileId: 'profile-1',
        agentProfileVersion: 1,
        initialPrompt: 'Hello',
        idempotencyKey: 'blocked-1',
      })
    ).rejects.toThrow('Default model is not ready.')
    expect(
      operations.some(
        (operation) =>
          operation === 'dev.session.create' || operation.startsWith('dev.session.launch')
      )
    ).toBe(false)
  })
})

// adea#404 P4: the main window and a session's pop-out are separate renderers with one origin.
// Each holds its own chat model; the unsent draft reaches the other window through localStorage
// and its storage event, which the browser delivers to every other window of the origin.
function sharedStorage() {
  const items = new Map<string, string>()
  type Listener = (event: { key: string | null; newValue: string | null }) => void
  const windows: Listener[][] = []
  const storage = {
    get length() {
      return items.size
    },
    key: (index: number) => [...items.keys()][index] ?? null,
    getItem: (key: string) => items.get(key) ?? null,
    setItem(key: string, value: string) {
      const previous = items.get(key)
      items.set(key, value)
      if (previous !== value) notify(key, value)
    },
    removeItem(key: string) {
      if (!items.delete(key)) return
      notify(key, null)
    },
  }
  let writer: Listener[] | undefined
  const notify = (key: string, newValue: string | null) => {
    for (const listeners of windows)
      if (listeners !== writer) for (const listener of listeners) listener({ key, newValue })
  }
  return {
    items,
    /** One window: its storage writes reach only the other windows, as the storage event does. */
    window() {
      const listeners: Listener[] = []
      windows.push(listeners)
      const own = {
        get length() {
          return storage.length
        },
        key: storage.key,
        getItem: storage.getItem,
        setItem(key: string, value: string) {
          writer = listeners
          storage.setItem(key, value)
          writer = undefined
        },
        removeItem(key: string) {
          writer = listeners
          storage.removeItem(key)
          writer = undefined
        },
      }
      return {
        storage: own,
        events: {
          addEventListener(
            _type: 'storage',
            listener: Listener,
            options?: { signal?: AbortSignal | undefined }
          ) {
            if (options?.signal?.aborted) return
            listeners.push(listener)
            options?.signal?.addEventListener('abort', () =>
              listeners.splice(listeners.indexOf(listener), 1)
            )
          },
        },
      }
    },
  }
}

function sessionRuntime(generation = 1) {
  return {
    ...createUnavailableDevRuntimeService(),
    execute: async (command: { operation: string }) => {
      const value =
        command.operation === 'dev.project.list'
          ? {
              items: [
                {
                  id: 'project-1',
                  scope: SCOPE,
                  repoIds: ['repo-1'],
                  lifecycle: 'ready',
                  version: 1,
                },
              ],
              observedAt: '2026-12-16T10:00:00.000Z',
            }
          : command.operation === 'dev.session.list'
            ? {
                items: [{ ...session(SCOPE), generation }],
                observedAt: '2026-12-16T10:00:00.000Z',
              }
            : { items: [], observedAt: '2026-12-16T10:00:00.000Z' }
      return {
        schemaVersion: 1,
        operation: command.operation,
        requestId: 'request-1',
        ok: true,
        value,
        observedAt: '2026-12-16T10:00:00.000Z',
      } as never
    },
  }
}

async function openWindow(
  shared: ReturnType<typeof sharedStorage>,
  { generation = 1, signal }: Readonly<{ generation?: number; signal?: AbortSignal }> = {}
) {
  const host = createDesktopChatModelHost(sessionRuntime(generation), {
    draftSync: { ...shared.window(), signal },
  })
  const model = host.get(SCOPE)
  await model.list()
  const attached = model.project().conversations[0]
  if (!attached) throw new Error('no conversation')
  const changed: string[] = []
  host.subscribeDrafts((id) => changed.push(id))
  return {
    host,
    model,
    conversation: host.restoreDraft(SCOPE, attached),
    changed,
  }
}

const identity = (conversation: { runtimeSessionId: string; generation: number }) => ({
  runtimeSessionId: conversation.runtimeSessionId,
  generation: conversation.generation,
  scopeKey: DRAFT_SCOPE_KEY,
})

const foreignDraft = (generation: number) =>
  JSON.stringify({ generation, at: 1, text: 'not for this window', blocks: [] })

const draftPrefix = (scope: Scope) =>
  `adea:dev-chat-draft:v1:${[scope.accountId, scope.workspaceId, scope.runtimeNodeId].join('/')}/`

describe('desktop chat draft across windows', () => {
  test('a draft typed in one window shows in the other, both ways, and a send clears both', async () => {
    const shared = sharedStorage()
    const main = await openWindow(shared)
    const popOut = await openWindow(shared)
    const id = popOut.conversation.runtimeSessionId

    popOut.host.setDraft(SCOPE, identity(popOut.conversation), 'unsent from the pop-out')
    expect(main.changed).toEqual([id])
    expect(popOut.changed).toEqual([])
    expect(main.model.switchTo(id).draft).toBe('unsent from the pop-out')

    main.host.setDraft(SCOPE, identity(main.conversation), 'edited in the main window')
    expect(popOut.model.switchTo(id).draft).toBe('edited in the main window')

    // Sending clears the draft; the other window must not keep a copy that could be sent twice.
    popOut.host.setDraft(SCOPE, identity(popOut.conversation), '')
    expect(main.model.switchTo(id).draft).toBe('')
    expect(shared.items.size).toBe(0)
  })

  test('the draft survives closing the pop-out, and a window opened later starts with it', async () => {
    const shared = sharedStorage()
    const main = await openWindow(shared)
    const pasted = {
      id: 'paste-1',
      seq: 1,
      lines: 3,
      content: 'one\ntwo\nthree',
    }
    {
      const popOut = await openWindow(shared)
      popOut.host.setDraft(SCOPE, identity(popOut.conversation), {
        text: 'keep [ Paste #1 · 3 lines ] this',
        blocks: [pasted],
      })
      // The pop-out closes: its model goes with it.
    }
    const id = main.conversation.runtimeSessionId
    expect(main.model.switchTo(id)).toMatchObject({
      draft: 'keep [ Paste #1 · 3 lines ] this',
      draftBlocks: [pasted],
    })
    const reopened = await openWindow(shared)
    expect(reopened.conversation).toMatchObject({
      draft: 'keep [ Paste #1 · 3 lines ] this',
      draftBlocks: [pasted],
    })
  })

  test('a draft typed before the app closed comes back when its session was resumed since', async () => {
    const shared = sharedStorage()
    const before = await openWindow(shared)
    before.host.setDraft(SCOPE, identity(before.conversation), 'half a thought')
    // The app starts again; resuming the session moved it to its next generation.
    const after = await openWindow(shared, { generation: 2 })
    expect(after.conversation).toMatchObject({ generation: 2, draft: 'half a thought' })
    // Kept as this generation's draft, so it also survives the next close, and a send clears it.
    const again = await openWindow(shared, { generation: 2 })
    expect(again.conversation.draft).toBe('half a thought')
    again.host.setDraft(SCOPE, identity(again.conversation), '')
    expect(shared.items.size).toBe(0)
  })

  test('a window behind the session never takes or erases the draft of a later generation', async () => {
    const shared = sharedStorage()
    const ahead = await openWindow(shared, { generation: 2 })
    ahead.host.setDraft(SCOPE, identity(ahead.conversation), 'typed after the resume')
    const behind = await openWindow(shared, { generation: 1 })
    expect(behind.conversation.draft).toBe('')
    expect((await openWindow(shared, { generation: 2 })).conversation.draft).toBe(
      'typed after the resume'
    )
  })

  test('a draft from another account, workspace or generation is not taken', async () => {
    const shared = sharedStorage()
    const main = await openWindow(shared)
    const other = shared.window()
    const id = main.conversation.runtimeSessionId
    other.storage.setItem(`${draftPrefix(OTHER_SCOPE)}${id}`, foreignDraft(1))
    other.storage.setItem(`${draftPrefix(OTHER_WORKSPACE_SCOPE)}${id}`, foreignDraft(1))
    other.storage.setItem(`${draftPrefix(SCOPE)}${id}`, foreignDraft(2))
    expect(main.changed).toEqual([])
    expect(main.model.switchTo(id).draft).toBe('')
  })

  test('a closed workspace stops following the drafts of other windows', async () => {
    // The window outlives every workspace switch, so its listener kept each closed workspace alive.
    const shared = sharedStorage()
    const closed = new AbortController()
    const main = await openWindow(shared, { signal: closed.signal })
    const popOut = await openWindow(shared)
    closed.abort()
    popOut.host.setDraft(SCOPE, identity(popOut.conversation), 'typed after the switch')
    expect(main.changed).toEqual([])
    // A model that finished loading after its workspace closed never starts to.
    const late = await openWindow(shared, { signal: closed.signal })
    popOut.host.setDraft(SCOPE, identity(popOut.conversation), 'typed later still')
    expect(late.changed).toEqual([])
  })

  test('keeps a bounded number of drafts', async () => {
    const shared = sharedStorage()
    const main = await openWindow(shared)
    const writer = shared.window()
    for (let index = 0; index < MAX_MIRRORED_DRAFTS + 5; index++)
      writer.storage.setItem(
        `adea:dev-chat-draft:v1:a/b/c/session-${index}`,
        JSON.stringify({
          generation: 1,
          at: index + 1,
          text: 'old',
          blocks: [],
        })
      )
    main.host.setDraft(SCOPE, identity(main.conversation), 'newest')
    expect(shared.items.size).toBe(MAX_MIRRORED_DRAFTS)
    expect(
      [...shared.items.keys()].some((key) => key.endsWith(main.conversation.runtimeSessionId))
    ).toBe(true)
  })
})
