import { createChatConversationModel } from '@adea-ai/dev-view/chat/model'
import type {
  ChatConversation,
  ChatConversationModel,
  ChatDraftValue,
  ConversationModelOptions,
} from '@adea-ai/dev-view/chat/model'
import type { Scope } from '@adea-ai/types/dev-runtime'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import { isPasteBlock } from '@adea-ai/ui/components/conversation/paste-tokens'

type DesktopChatDraftIdentity = Readonly<{
  runtimeSessionId: string
  generation: number
}>

export type DesktopChatDraftWriteIdentity = Readonly<
  DesktopChatDraftIdentity & { scopeKey: string }
>

type DesktopChatReadingPosition = Readonly<{
  top: number
  following: boolean
}>

export type DesktopChatModelHost = Readonly<{
  readingPosition(
    scope: Scope,
    identity: DesktopChatDraftIdentity
  ): DesktopChatReadingPosition | undefined
  setReadingPosition(
    scope: Scope,
    identity: DesktopChatDraftIdentity,
    position: DesktopChatReadingPosition
  ): void
  get(scope: Scope): ChatConversationModel
  draftRevision(scope: Scope, runtimeSessionId: string): number
  setDraft(
    scope: Scope,
    identity: DesktopChatDraftWriteIdentity,
    draft: string | ChatDraftValue,
    expectedRevision?: number
  ): ChatConversation | undefined
  /**
   * The conversation with the session's unsent draft from another ADEA window (a pop-out,
   * adea#404) when this window holds none, or as it was. Call once a conversation is attached.
   */
  restoreDraft(scope: Scope, conversation: ChatConversation): ChatConversation
  /** Calls `listener` with a session id when that session's draft changed outside its open chat. */
  subscribeDrafts(listener: (runtimeSessionId: string) => void): () => void
  /** Tells those listeners of a draft this window changed for a chat that is no longer open. */
  announceDraft(runtimeSessionId: string): void
}>

/** The browser surfaces the cross-window draft mirror uses: `localStorage` and the window. */
export type DesktopChatDraftSync = Readonly<{
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>
  events: Readonly<{
    addEventListener(
      type: 'storage',
      listener: (event: Readonly<{ key: string | null; newValue: string | null }>) => void,
      options?: Readonly<{ signal?: AbortSignal | undefined }>
    ): void
  }>
  /** Stops following the other windows: aborted when the workspace that owns the host closes. */
  signal?: AbortSignal | undefined
}>

export function createDesktopChatDraftChangeHandler(
  input: Readonly<{
    scope: Scope
    modelHost: DesktopChatModelHost
    lifecycle: DesktopChatLifecycleFence
    request: number
    onConversationChange: (conversation: ChatConversation) => void
  }>
): (
  draft: string | ChatDraftValue,
  identity: DesktopChatDraftWriteIdentity,
  expectedRevision?: number
) => void {
  return (draft, identity, expectedRevision) => {
    // The draft belongs to its session, not to the chat on screen: a send that ends after another
    // chat was opened still clears the text it sent. That chat is not put back on screen; if its
    // session was opened again meanwhile, the chat now showing it takes the draft.
    const next = input.modelHost.setDraft(input.scope, identity, draft, expectedRevision)
    if (!next) return
    if (input.lifecycle.isCurrent(input.request)) input.onConversationChange(next)
    else input.modelHost.announceDraft(next.runtimeSessionId)
  }
}

export type DesktopChatLifecycleFence = Readonly<{
  begin(): number
  current(): number
  invalidate(): void
  isCurrent(token: number): boolean
}>

/**
 * Keeps async onboarding/attach continuations tied to the current mounted
 * host. A cleanup or newer load invalidates every older continuation.
 */
export function createDesktopChatLifecycleFence(): DesktopChatLifecycleFence {
  let token = 0
  return {
    begin: () => {
      token += 1
      return token
    },
    current: () => token,
    invalidate: () => {
      token += 1
    },
    isCurrent: (candidate) => candidate === token,
  }
}

export function attachFirstRunConversationIfCurrent(
  input: Readonly<{
    created: Pick<ChatConversation, 'runtimeSessionId'>
    currentModel: () => ChatConversationModel | undefined
    lifecycle: DesktopChatLifecycleFence
    model: ChatConversationModel
    onAttached: (conversation: ChatConversation) => void
    request: number
  }>
): void {
  if (!input.lifecycle.isCurrent(input.request)) return
  void input.model
    .attach(input.created.runtimeSessionId)
    .then((next) => {
      if (!input.lifecycle.isCurrent(input.request) || input.currentModel() !== input.model) return
      input.onAttached(next)
    })
    // The session exists even when this read fails: Dev view lists it from the runtime's own
    // projection, so a failed attach only skips opening it here, never throws unhandled.
    .catch(() => undefined)
}

/**
 * Binds onboarding creation to the model rendered by the current Solid scope.
 * The model accessor is evaluated while that scope is live; the returned
 * callback only carries the immutable model into deferred work.
 */
export function createFirstRunConversationHandler(
  input: Readonly<{
    getModel: () => ChatConversationModel
    currentModel: () => ChatConversationModel | undefined
    lifecycle: DesktopChatLifecycleFence
    onAttached: (conversation: ChatConversation) => void
    request: number
  }>
): (created: Pick<ChatConversation, 'runtimeSessionId'>) => void {
  const model = input.getModel()
  return (created) => {
    attachFirstRunConversationIfCurrent({
      created,
      currentModel: input.currentModel,
      lifecycle: input.lifecycle,
      model,
      onAttached: input.onAttached,
      request: input.request,
    })
  }
}

function scopeKey(scope: Scope): string {
  return `${scope.accountId}\u0000${scope.workspaceId}\u0000${scope.runtimeNodeId}`
}

function sameScope(left: Scope, right: Scope): boolean {
  return (
    left.accountId === right.accountId &&
    left.workspaceId === right.workspaceId &&
    left.runtimeNodeId === right.runtimeNodeId
  )
}

// Unsent drafts are mirrored per session so every ADEA window of a session (the main window and
// its pop-outs, adea#404) shows one draft, and closing a pop-out keeps it. The key carries the
// exact account, workspace and runtime node, so a draft never crosses a signed-in scope. Bounded:
// a sent or cleared draft removes its entry, at most MAX_MIRRORED_DRAFTS are kept, and a draft
// larger than MAX_MIRRORED_DRAFT_CHARS stays in its own window only.
const DRAFT_STORAGE_PREFIX = 'adea:dev-chat-draft:v1:'
export const MAX_MIRRORED_DRAFTS = 20
const MAX_MIRRORED_DRAFT_CHARS = 256_000

type MirroredDraft = Readonly<{ generation: number; at: number } & ChatDraftValue>

function draftScopePrefix(scope: Scope): string {
  return `${DRAFT_STORAGE_PREFIX}${encodeURIComponent(scope.accountId)}/${encodeURIComponent(
    scope.workspaceId
  )}/${encodeURIComponent(scope.runtimeNodeId)}/`
}

type ParsedMirroredRecord = Readonly<{
  generation: number
  at: number
  text: string
  blocks: readonly unknown[]
}>

function parseMirroredRecord(raw: string | null): ParsedMirroredRecord | undefined {
  if (raw === null) return undefined
  try {
    const value = JSON.parse(raw) as Partial<Record<keyof MirroredDraft, unknown>>
    if (
      !Number.isSafeInteger(value.generation) ||
      typeof value.text !== 'string' ||
      !Array.isArray(value.blocks)
    )
      return undefined
    return {
      generation: value.generation as number,
      at: typeof value.at === 'number' ? value.at : 0,
      text: value.text,
      blocks: value.blocks,
    }
  } catch {
    return undefined
  }
}

function parseMirroredDraft(raw: string | null): MirroredDraft | undefined {
  const parsed = parseMirroredRecord(raw)
  if (!parsed) return undefined
  const blocks = parsed.blocks
  for (let index = 0; index < blocks.length; index += 1) {
    if (isPasteBlock(blocks[index])) continue
    return {
      generation: parsed.generation,
      at: parsed.at,
      text: parsed.text,
      blocks: blocks.filter(isPasteBlock),
    }
  }
  return {
    generation: parsed.generation,
    at: parsed.at,
    text: parsed.text,
    blocks: blocks as ChatDraftValue['blocks'],
  }
}

function sameDraftValue(
  leftText: string,
  leftBlocks: ChatDraftValue['blocks'],
  rightText: string,
  rightBlocks: ChatDraftValue['blocks']
): boolean {
  if (leftText !== rightText || leftBlocks.length !== rightBlocks.length) return false
  for (let index = 0; index < leftBlocks.length; index += 1) {
    const block = leftBlocks[index]
    const other = rightBlocks[index]
    if (
      other === undefined ||
      block.id !== other.id ||
      block.seq !== other.seq ||
      block.lines !== other.lines ||
      block.content !== other.content
    )
      return false
  }
  return true
}

const conversationIn = (
  current: ChatConversationModel,
  runtimeSessionId: string
): ChatConversation | undefined => {
  try {
    return current.switchTo(runtimeSessionId)
  } catch {
    return undefined
  }
}

type ReadingEntry = {
  runtimeSessionId: string
  generation: number
  position: DesktopChatReadingPosition
  previous: ReadingEntry | undefined
  next: ReadingEntry | undefined
}

/**
 * Owns the runtime Chat model at the desktop workspace boundary. The cache is
 * instance-scoped, holds only the current authenticated runtime scope, and is
 * therefore shared by Chat remounts without becoming a process-global store.
 */
export function createDesktopChatModelHost(
  runtime: DevRuntimeService,
  options: Pick<ConversationModelOptions, 'initialModel'> &
    Readonly<{ draftSync?: DesktopChatDraftSync }> = {}
): DesktopChatModelHost {
  let activeKey: string | undefined
  let activeScope: Scope | undefined
  let activePrefix: string | undefined
  let model: ChatConversationModel | undefined
  const readingPositions = new Map<string, Map<number, ReadingEntry>>()
  let readingHead: ReadingEntry | undefined
  let readingTail: ReadingEntry | undefined
  let readingCount = 0
  const draftListeners = new Set<(runtimeSessionId: string) => void>()
  const sync = options.draftSync

  const matchesActiveScope = (scope: Scope): boolean => {
    const active = activeScope
    if (!active) return false
    if (sameScope(active, scope)) return true
    // Preserve the exact delimiter-key contract for unusual scope identifiers.
    return activeKey === scopeKey(scope)
  }

  const scopePrefix = (scope: Scope): string => {
    const active = activeScope
    if (active && sameScope(active, scope)) {
      if (activePrefix === undefined) activePrefix = draftScopePrefix(active)
      return activePrefix
    }
    return draftScopePrefix(scope)
  }

  const unlinkReading = (entry: ReadingEntry) => {
    const previous = entry.previous
    const next = entry.next
    if (previous) previous.next = next
    else readingHead = next
    if (next) next.previous = previous
    else readingTail = previous
    entry.previous = undefined
    entry.next = undefined
    readingCount -= 1
  }

  const removeReading = (entry: ReadingEntry) => {
    unlinkReading(entry)
    const byGeneration = readingPositions.get(entry.runtimeSessionId)
    if (!byGeneration) return
    byGeneration.delete(entry.generation)
    if (byGeneration.size === 0) readingPositions.delete(entry.runtimeSessionId)
  }

  const clearReadingPositions = () => {
    readingPositions.clear()
    readingHead = undefined
    readingTail = undefined
    readingCount = 0
  }

  const storeReadingPosition = (
    runtimeSessionId: string,
    generation: number,
    position: DesktopChatReadingPosition
  ) => {
    const existing = readingPositions.get(runtimeSessionId)?.get(generation)
    if (existing) removeReading(existing)
    const entry: ReadingEntry = {
      runtimeSessionId,
      generation,
      position: { top: position.top, following: position.following },
      previous: readingTail,
      next: undefined,
    }
    if (readingTail) readingTail.next = entry
    else readingHead = entry
    readingTail = entry
    readingCount += 1
    let byGeneration = readingPositions.get(runtimeSessionId)
    if (!byGeneration) {
      byGeneration = new Map()
      readingPositions.set(runtimeSessionId, byGeneration)
    }
    byGeneration.set(generation, entry)
    // Presentation snapshots cannot become an unbounded secondary session store.
    if (readingCount > 100) {
      const oldest = readingHead
      if (oldest) removeReading(oldest)
    }
  }

  const pruneMirrors = (
    storage: DesktopChatDraftSync['storage'],
    newKey: string,
    newGeneration: number,
    newText: string,
    newBlocks: ChatDraftValue['blocks'],
    newAt: number
  ) => {
    const keys: string[] = []
    const total = storage.length
    for (let index = 0; index < total; index += 1) {
      const name = storage.key(index)
      if (name === null || !name.startsWith(DRAFT_STORAGE_PREFIX)) continue
      keys.push(name)
    }
    if (keys.length <= MAX_MIRRORED_DRAFTS) return
    const newRecordIsValid =
      Number.isSafeInteger(newGeneration) && typeof newText === 'string' && Array.isArray(newBlocks)
    const mirrored: { key: string; at: number }[] = []
    for (const key of keys) {
      const at =
        key === newKey
          ? newRecordIsValid
            ? newAt
            : 0
          : (parseMirroredRecord(storage.getItem(key))?.at ?? 0)
      mirrored.push({ key, at })
    }
    mirrored.sort((left, right) => left.at - right.at)
    const removeCount = mirrored.length - MAX_MIRRORED_DRAFTS
    for (let index = 0; index < removeCount; index += 1) storage.removeItem(mirrored[index].key)
  }

  const readMirror = (scope: Scope, runtimeSessionId: string): MirroredDraft | undefined => {
    try {
      return parseMirroredDraft(
        sync?.storage.getItem(`${scopePrefix(scope)}${encodeURIComponent(runtimeSessionId)}`) ??
          null
      )
    } catch {
      return undefined
    }
  }

  const writeMirror = (
    scope: Scope,
    runtimeSessionId: string,
    generation: number,
    text: string,
    blocks: ChatDraftValue['blocks']
  ) => {
    if (!sync) return
    const key = `${scopePrefix(scope)}${encodeURIComponent(runtimeSessionId)}`
    try {
      let size = text.length
      for (let index = 0; index < blocks.length; index += 1) size += blocks[index].content.length
      if (text.length === 0 || size > MAX_MIRRORED_DRAFT_CHARS) {
        sync.storage.removeItem(key)
        return
      }
      const record: MirroredDraft = { generation, at: Date.now(), text, blocks }
      const lengthBefore = sync.storage.length
      sync.storage.setItem(key, JSON.stringify(record))
      const lengthAfter = sync.storage.length
      if (lengthAfter === lengthBefore || lengthAfter <= MAX_MIRRORED_DRAFTS) return
      pruneMirrors(sync.storage, key, generation, text, blocks, record.at)
    } catch {
      // Storage refused (quota, blocked): the draft stays in this window only.
    }
  }

  // Another window wrote a session's draft: this window's model takes it, and the mounted chat
  // for that session is told. Storage events reach only the other windows, so this never echoes.
  const followDraft = (event: Readonly<{ key: string | null; newValue: string | null }>) => {
    if (!model || !activeScope || event.key === null) return
    const prefix = scopePrefix(activeScope)
    if (!event.key.startsWith(prefix)) return
    const runtimeSessionId = decodeURIComponent(event.key.slice(prefix.length))
    const current = conversationIn(model, runtimeSessionId)
    if (!current) return
    const mirrored = parseMirroredDraft(event.newValue)
    if (mirrored && mirrored.generation !== current.generation) return
    const next = mirrored ?? { text: '', blocks: [] }
    if (sameDraftValue(current.draft, current.draftBlocks, next.text, next.blocks)) return
    model.setDraft(runtimeSessionId, { text: next.text, blocks: next.blocks })
    for (const listener of draftListeners) listener(runtimeSessionId)
  }
  sync?.events.addEventListener('storage', followDraft, { signal: sync.signal })

  const activate = (scope: Scope): ChatConversationModel => {
    if (model && activeScope && sameScope(activeScope, scope)) return model
    const key = scopeKey(scope)
    if (model && activeKey === key) return model
    clearReadingPositions()
    activeKey = key
    activeScope = scope
    activePrefix = undefined
    model = createChatConversationModel(runtime, scope, options)
    return model
  }

  return {
    readingPosition(scope, identity) {
      if (!matchesActiveScope(scope)) return undefined
      return readingPositions.get(identity.runtimeSessionId)?.get(identity.generation)?.position
    },
    setReadingPosition(scope, identity, position) {
      if (!matchesActiveScope(scope) || !Number.isFinite(position.top) || position.top < 0) return
      storeReadingPosition(identity.runtimeSessionId, identity.generation, position)
    },
    get(scope) {
      return activate(scope)
    },
    draftRevision(scope, runtimeSessionId) {
      if (!matchesActiveScope(scope)) return 0
      return model?.draftRevision(runtimeSessionId) ?? 0
    },
    setDraft(scope, identity, draft, expectedRevision) {
      if (!model || !matchesActiveScope(scope) || identity.scopeKey !== activeKey) return undefined
      const next = model.setDraftIfCurrent(
        identity.runtimeSessionId,
        identity.generation,
        draft,
        expectedRevision
      )
      if (next)
        writeMirror(
          scope,
          identity.runtimeSessionId,
          identity.generation,
          next.draft,
          next.draftBlocks
        )
      return next
    },
    restoreDraft(scope, conversation) {
      if (!sync || !model || !matchesActiveScope(scope) || !sameScopeKey(conversation, scope))
        return conversation
      const mirrored = readMirror(scope, conversation.runtimeSessionId)
      if (mirrored && mirrored.generation === conversation.generation) {
        if (
          sameDraftValue(
            conversation.draft,
            conversation.draftBlocks,
            mirrored.text,
            mirrored.blocks
          )
        )
          return conversation
        return model.setDraft(conversation.runtimeSessionId, {
          text: mirrored.text,
          blocks: mirrored.blocks,
        })
      }
      // This window is behind the session: the later generation's draft is not its to touch.
      if (mirrored && mirrored.generation > conversation.generation) return conversation
      // Typed before the session was resumed (each resume is a new generation, so the draft of an
      // app that was closed is always from an earlier one): the unsent text moves along with it.
      const kept =
        conversation.draft.length === 0 && mirrored
          ? model.setDraft(conversation.runtimeSessionId, {
              text: mirrored.text,
              blocks: mirrored.blocks,
            })
          : conversation
      // This window held a draft the other windows have not seen yet: share it.
      if (kept.draft.length > 0 || mirrored)
        writeMirror(
          scope,
          conversation.runtimeSessionId,
          conversation.generation,
          kept.draft,
          kept.draftBlocks
        )
      return kept
    },
    subscribeDrafts(listener) {
      draftListeners.add(listener)
      return () => draftListeners.delete(listener)
    },
    announceDraft(runtimeSessionId) {
      for (const listener of draftListeners) listener(runtimeSessionId)
    },
  }
}

const sameScopeKey = (conversation: ChatConversation, scope: Scope) =>
  sameScope(conversation.scope, scope) || scopeKey(conversation.scope) === scopeKey(scope)
