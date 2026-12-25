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
  return `${DRAFT_STORAGE_PREFIX}${[scope.accountId, scope.workspaceId, scope.runtimeNodeId]
    .map(encodeURIComponent)
    .join('/')}/`
}

function parseMirroredDraft(raw: string | null): MirroredDraft | undefined {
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
      blocks: value.blocks.filter(isPasteBlock),
    }
  } catch {
    return undefined
  }
}

function sameDraftValue(
  left: Readonly<{ text: string; blocks: ChatDraftValue['blocks'] }>,
  right: Readonly<{ text: string; blocks: ChatDraftValue['blocks'] }>
): boolean {
  return (
    left.text === right.text &&
    left.blocks.length === right.blocks.length &&
    left.blocks.every((block, index) => {
      const other = right.blocks[index]
      return (
        other !== undefined &&
        block.id === other.id &&
        block.seq === other.seq &&
        block.lines === other.lines &&
        block.content === other.content
      )
    })
  )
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

function readingKey(identity: DesktopChatDraftIdentity): string {
  return `${identity.runtimeSessionId}\u0000${identity.generation}`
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
  let model: ChatConversationModel | undefined
  const readingPositions = new Map<string, DesktopChatReadingPosition>()
  const draftListeners = new Set<(runtimeSessionId: string) => void>()
  const sync = options.draftSync

  const readMirror = (scope: Scope, runtimeSessionId: string): MirroredDraft | undefined => {
    try {
      return parseMirroredDraft(
        sync?.storage.getItem(
          `${draftScopePrefix(scope)}${encodeURIComponent(runtimeSessionId)}`
        ) ?? null
      )
    } catch {
      return undefined
    }
  }

  const writeMirror = (
    scope: Scope,
    runtimeSessionId: string,
    generation: number,
    draft: Readonly<{ text: string; blocks: ChatDraftValue['blocks'] }>
  ) => {
    if (!sync) return
    const key = `${draftScopePrefix(scope)}${encodeURIComponent(runtimeSessionId)}`
    try {
      const size =
        draft.text.length + draft.blocks.reduce((total, block) => total + block.content.length, 0)
      if (draft.text.length === 0 || size > MAX_MIRRORED_DRAFT_CHARS) {
        sync.storage.removeItem(key)
        return
      }
      const record: MirroredDraft = {
        generation,
        at: Date.now(),
        text: draft.text,
        blocks: draft.blocks,
      }
      const known = sync.storage.getItem(key) !== null
      sync.storage.setItem(key, JSON.stringify(record))
      if (known) return
      const mirrored: { key: string; at: number }[] = []
      for (let index = 0; index < sync.storage.length; index++) {
        const name = sync.storage.key(index)
        if (name === null || !name.startsWith(DRAFT_STORAGE_PREFIX)) continue
        mirrored.push({
          key: name,
          at: parseMirroredDraft(sync.storage.getItem(name))?.at ?? 0,
        })
      }
      mirrored.sort((left, right) => left.at - right.at)
      for (const entry of mirrored.slice(0, Math.max(0, mirrored.length - MAX_MIRRORED_DRAFTS)))
        sync.storage.removeItem(entry.key)
    } catch {
      // Storage refused (quota, blocked): the draft stays in this window only.
    }
  }

  // Another window wrote a session's draft: this window's model takes it, and the mounted chat
  // for that session is told. Storage events reach only the other windows, so this never echoes.
  const followDraft = (event: Readonly<{ key: string | null; newValue: string | null }>) => {
    if (!model || !activeScope || event.key === null) return
    const prefix = draftScopePrefix(activeScope)
    if (!event.key.startsWith(prefix)) return
    const runtimeSessionId = decodeURIComponent(event.key.slice(prefix.length))
    const current = conversationIn(model, runtimeSessionId)
    if (!current) return
    const mirrored = parseMirroredDraft(event.newValue)
    if (mirrored && mirrored.generation !== current.generation) return
    const next = mirrored ?? { text: '', blocks: [] }
    if (sameDraftValue({ text: current.draft, blocks: current.draftBlocks }, next)) return
    model.setDraft(runtimeSessionId, { text: next.text, blocks: next.blocks })
    for (const listener of draftListeners) listener(runtimeSessionId)
  }
  sync?.events.addEventListener('storage', followDraft, { signal: sync.signal })

  const activate = (scope: Scope): ChatConversationModel => {
    const key = scopeKey(scope)
    if (model && activeKey === key) return model
    readingPositions.clear()
    activeKey = key
    activeScope = scope
    model = createChatConversationModel(runtime, scope, options)
    return model
  }

  return {
    readingPosition(scope, identity) {
      if (activeKey !== scopeKey(scope)) return undefined
      return readingPositions.get(readingKey(identity))
    },
    setReadingPosition(scope, identity, position) {
      if (activeKey !== scopeKey(scope) || !Number.isFinite(position.top) || position.top < 0)
        return
      const key = readingKey(identity)
      readingPositions.delete(key)
      readingPositions.set(key, { top: position.top, following: position.following })
      // Presentation snapshots cannot become an unbounded secondary session store.
      if (readingPositions.size > 100) {
        const oldest = readingPositions.keys().next().value
        if (oldest !== undefined) readingPositions.delete(oldest)
      }
    },
    get(scope) {
      return activate(scope)
    },
    draftRevision(scope, runtimeSessionId) {
      if (activeKey !== scopeKey(scope)) return 0
      return model?.draftRevision(runtimeSessionId) ?? 0
    },
    setDraft(scope, identity, draft, expectedRevision) {
      if (!model || activeKey !== scopeKey(scope) || identity.scopeKey !== scopeKey(scope))
        return undefined
      const next = model.setDraftIfCurrent(
        identity.runtimeSessionId,
        identity.generation,
        draft,
        expectedRevision
      )
      if (next)
        writeMirror(scope, identity.runtimeSessionId, identity.generation, {
          text: next.draft,
          blocks: next.draftBlocks,
        })
      return next
    },
    restoreDraft(scope, conversation) {
      if (!sync || !model || activeKey !== scopeKey(scope) || !sameScopeKey(conversation, scope))
        return conversation
      const mirrored = readMirror(scope, conversation.runtimeSessionId)
      const held = {
        text: conversation.draft,
        blocks: conversation.draftBlocks,
      }
      if (mirrored && mirrored.generation === conversation.generation) {
        if (sameDraftValue(held, mirrored)) return conversation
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
        held.text.length === 0 && mirrored
          ? model.setDraft(conversation.runtimeSessionId, {
              text: mirrored.text,
              blocks: mirrored.blocks,
            })
          : conversation
      // This window held a draft the other windows have not seen yet: share it.
      if (kept.draft.length > 0 || mirrored)
        writeMirror(scope, conversation.runtimeSessionId, conversation.generation, {
          text: kept.draft,
          blocks: kept.draftBlocks,
        })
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
  scopeKey(conversation.scope) === scopeKey(scope)
