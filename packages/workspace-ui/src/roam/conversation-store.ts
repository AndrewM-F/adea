// One Roam conversation as this window sees it: the newest entries, the run under way and the
// queue. Roam holds the conversation; this only follows it, and forgets it when it is closed.
import type {
  RoamConversationEvent,
  RoamConversationOps,
  RoamConversationParts,
  RoamConversationTarget,
  RoamEntry,
  RoamLive,
} from '@adea-ai/types/roam/conversation'
import { RoamError, type RoamConnection } from '@adea-ai/types/roam/core'

export type RoamConversationState = Readonly<{
  /** `waiting`: Roam cannot tell now and the next event will; `ended`: it will not come back by itself. */
  status: 'opening' | 'live' | 'waiting' | 'ended'
  error?: RoamError
  /** Oldest first, without a gap. */
  entries: readonly RoamEntry[]
  /** Where the page before `entries` ends; absent at the start of the conversation. */
  before?: number
  older: 'idle' | 'loading' | 'failed'
}> &
  Partial<Readonly<RoamConversationParts>>

const OPENING: RoamConversationState = { status: 'opening', entries: [], older: 'idle' }
const PARTS = ['live', 'queue', 'figures', 'may', 'returned'] as const

function appended(
  live: RoamLive,
  change: { part: number; text: string } | { call: string; text: string }
): RoamLive {
  if ('part' in change)
    return {
      ...live,
      parts: live.parts.map((part, index) =>
        index === change.part && part.type !== 'call'
          ? { ...part, text: part.text + change.text }
          : part
      ),
    }
  return {
    ...live,
    tools: live.tools.map((tool) =>
      tool.call === change.call ? { ...tool, output: tool.output + change.text } : tool
    ),
  }
}

/** What the conversation is after `event`. Entries are merged by id, so a repeated one never doubles. */
export function applyRoamEvent(
  state: RoamConversationState,
  event: RoamConversationEvent
): RoamConversationState {
  if (event.type === 'waiting') return { ...state, status: 'waiting' }
  const newest = state.entries.at(-1)?.id ?? 0
  const { error: _ended, ...rest } = state
  const next: { -readonly [Key in keyof RoamConversationState]: RoamConversationState[Key] } = {
    ...rest,
    status: 'live',
  }
  if (event.type === 'snapshot') {
    // The older entries held here stay only when nothing can be missing between them and these.
    const joins =
      newest > 0 && (event.before ?? 0) <= newest && (event.entries.at(-1)?.id ?? 0) >= newest
    const first = event.entries[0]?.id ?? Infinity
    if (joins) next.entries = [...state.entries.filter(({ id }) => id < first), ...event.entries]
    else {
      next.entries = event.entries
      next.older = 'idle'
      if (event.before === undefined) delete next.before
      else next.before = event.before
    }
  } else if (event.entries?.length) {
    next.entries = [...state.entries, ...event.entries.filter(({ id }) => id > newest)]
  }
  for (const part of PARTS)
    if (event[part] !== undefined) Object.assign(next, { [part]: event[part] })
  if (event.type === 'change' && next.live)
    for (const change of event.append ?? []) next.live = appended(next.live, change)
  return next
}

export type RoamConversationStore = Readonly<{
  state(): RoamConversationState
  /** Loads the page before the entries held. A failure shows in `older`, and calling again retries. */
  loadOlder(): Promise<void>
  /** Opens the conversation again after it `ended`. */
  reopen(): void
  dispose(): void
}>

export function createRoamConversationStore(
  options: Readonly<{
    roam: RoamConnection<RoamConversationOps>
    target: RoamConversationTarget
    onChange: () => void
  }>
): RoamConversationStore {
  const { roam, target } = options
  let state = OPENING
  let stop: (() => void) | undefined
  let disposed = false
  let round = 0
  const set = (next: RoamConversationState) => {
    if (disposed) return
    state = next
    options.onChange()
  }
  const open = () => {
    const mine = ++round
    stop?.()
    stop = roam.watch('conversation.watch', target, {
      onEvent: (event) => {
        if (mine === round) set(applyRoamEvent(state, event))
      },
      onWaiting: () => {
        if (mine === round) set(applyRoamEvent(state, { type: 'waiting' }))
      },
      onEnd: (error) => {
        if (mine === round)
          set({ ...state, status: 'ended', error: error ?? new RoamError('unavailable') })
      },
    })
  }
  open()
  return {
    state: () => state,
    async loadOlder() {
      const { before } = state
      if (before === undefined || state.older === 'loading') return
      set({ ...state, older: 'loading' })
      try {
        const page = await roam.call('conversation.entries', { ...target, before })
        // A snapshot that started over meanwhile asks for its own pages.
        if (state.before !== before) return
        const { before: _joined, ...rest } = state
        const first = state.entries[0]?.id ?? Infinity
        set({
          ...rest,
          older: 'idle',
          entries: [...page.entries.filter(({ id }) => id < first), ...state.entries],
          ...(page.before === undefined ? {} : { before: page.before }),
        })
      } catch {
        if (state.before === before) set({ ...state, older: 'failed' })
      }
    },
    reopen() {
      if (disposed || state.status !== 'ended') return
      const { error: _ended, ...rest } = state
      set({ ...rest, status: 'opening' })
      open()
    },
    dispose() {
      disposed = true
      round += 1
      stop?.()
    },
  }
}
