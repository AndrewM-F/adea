// A group whose agents answer from this machine's Pi Roam. Each agent has a Roam session of its own,
// and Roam knows nothing of the group, so what makes them one conversation is kept here: whose turn
// is next, and what the others said since an agent's last answer.
//
// The agents one message addresses answer in the order it names them, each reading the answers
// before its own. Turns for different messages run side by side unless they are the same agent's.
import type { LocalAgentStore, StoredLeadTurn, StoredMessage } from './store'
import { ROAM_TURN_HOST } from './roam-turns'

/** How long a message's agents wait for each other. Past it the rest answer side by side: a turn
 * can only start within half an hour of its message, and one slow agent must not cost the others. */
export const GROUP_ORDER_MS = 10 * 60_000
/** How long a turn that has not started yet, and does not wait itself, still keeps its place. */
export const GROUP_START_MS = 30_000
const POLL_MS = 5_000

export type RoamGroupOptions = Readonly<{
  store: Pick<LocalAgentStore, 'openLeadTurns' | 'channel' | 'listChannels'>
  now: () => Date
  /** The turn went to Roam, or is on its way there, and has not ended. */
  runs: (turn: StoredLeadTurn) => boolean
  /** The turn waits here for another one. */
  held: (turn: StoredLeadTurn) => boolean
  /** Reads a waiting turn again, and starts it when nothing is ahead of it any more. */
  drive: (turn: StoredLeadTurn) => Promise<void>
  /** When a turn may no longer start. */
  lifetimeMs: number
  pollMs?: number
}>

export function createRoamGroup(options: RoamGroupOptions) {
  const { store } = options
  /** When each turn last changed, for the ones that are about to start. */
  const moved = new Map<string, number>()
  const driving = new Set<string>()
  const again = new Set<string>()
  const timers = new Map<string, ReturnType<typeof setTimeout>>()

  const applies = (turn: StoredLeadTurn) =>
    turn.host === ROAM_TURN_HOST &&
    !turn.restored &&
    store.channel(turn.channelId)?.kind === 'group'

  /** The group's turns in Roam that have not ended, in the order they were asked. */
  const open = (channelId: string) => store.openLeadTurns(channelId).filter(applies)

  /** The turns this one waits for now. Only turns asked before it can hold it before they start, so
   * two turns never wait for each other. */
  function ahead(turn: StoredLeadTurn): StoredLeadTurn[] {
    const at = options.now().getTime()
    const turns = open(turn.channelId)
    const place = turns.findIndex(({ intentId }) => intentId === turn.intentId)
    if (place < 0) return []
    const ordered = at - Date.parse(turn.admittedAt) < GROUP_ORDER_MS
    return turns.filter((other, index) => {
      if (index === place) return false
      const sameAgent = other.agentId === turn.agentId
      const before = other.messageId === turn.messageId && index < place && ordered
      if (!sameAgent && !before) return false
      if (options.runs(other)) return true
      if (index > place || at - Date.parse(other.admittedAt) >= options.lifetimeMs) return false
      if (options.held(other)) return true
      const { state, reasonCode } = other.status
      // One that was refused waits for the person, and nobody waits for it.
      if (state !== 'prepared' && !(state === 'blocked' && !reasonCode)) return false
      return at - (moved.get(other.intentId) ?? Date.parse(other.admittedAt)) < GROUP_START_MS
    })
  }

  async function advance(channelId: string): Promise<void> {
    // A change that comes while the turns are gone through asks for one more round.
    if (driving.has(channelId)) return void again.add(channelId)
    driving.add(channelId)
    try {
      for (const turn of open(channelId).filter(options.held))
        await options.drive(turn).catch(() => undefined)
    } finally {
      driving.delete(channelId)
    }
    const pollMs = again.delete(channelId) ? 0 : (options.pollMs ?? POLL_MS)
    if (open(channelId).some(options.held)) soon(channelId, pollMs)
  }

  /** Drives the group's waiting turns after `ms`, or sooner when that was asked already. */
  function soon(channelId: string, ms: number): void {
    if (timers.has(channelId)) {
      if (ms > 0) return
      clearTimeout(timers.get(channelId))
    }
    const timer = setTimeout(() => {
      timers.delete(channelId)
      if (store.channel(channelId)?.lifecycleState === 'active') void advance(channelId)
    }, ms)
    timer.unref?.()
    timers.set(channelId, timer)
  }

  return {
    applies,
    ahead,
    /** A turn waits here: it goes on by itself, also when nothing reads it. */
    waits: (turn: StoredLeadTurn) => soon(turn.channelId, options.pollMs ?? POLL_MS),
    /** A turn was recorded. In a new state the ones behind it may go on, window open or not. */
    recorded(turn: StoredLeadTurn, state: unknown): void {
      if (!applies(turn)) return
      const turns = open(turn.channelId)
      if (turns.some(({ intentId }) => intentId === turn.intentId))
        moved.set(turn.intentId, options.now().getTime())
      else moved.delete(turn.intentId)
      if (turn.status.state !== state && turns.some(options.held)) soon(turn.channelId, 0)
    },
    /** The turns that waited when the app closed go on. */
    resume(): void {
      for (const channel of store.listChannels())
        if (channel.kind === 'group' && open(channel.id).some(options.held)) soon(channel.id, 0)
    },
  }
}

/**
 * What an agent has not read yet of its group, oldest first: everything before the message it
 * answers, and the answers other agents gave to it meanwhile. A person's later messages are their
 * own. `last` is the message of the agent's last finished turn, and `seen` the newest answer that
 * turn was given.
 */
export function unreadInGroup(
  input: Readonly<{
    messages: readonly StoredMessage[]
    message: StoredMessage
    agentId: string
    last?: Readonly<{ sequence: number; seen?: number }>
  }>
): StoredMessage[] {
  const { message, agentId, last } = input
  return input.messages
    .filter((item) => {
      if (item.id === message.id) return false
      const agent = item.sender.kind === 'agent' ? item.sender.agentId : undefined
      if (item.sequence > message.sequence && agent === undefined) return false
      if (!last) return true
      if (agent === agentId || item.sequence <= last.sequence) return false
      return agent === undefined || item.sequence > (last.seen ?? 0)
    })
    .toSorted((left, right) => left.sequence - right.sequence)
}
