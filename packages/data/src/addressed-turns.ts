import type {
  AgentHqApiClient,
  ApiAddressedTurn,
  ApiAddressedTurnCancelResponse,
  ApiAddressedTurnInput,
  ApiAddressedTurnResponse,
  ApiAddressedTurnState,
} from '@adea-ai/api-client'
import { pageIdle } from '@adea-ai/state/visible-interval'
import { type QueryClient, useQueryClient } from '@tanstack/solid-query'
import { useMutation, useQuery } from './use-query'
import { audienceEpochNow } from './audience-epoch'

import { type MaybeAccessor, resolveAccessor } from './accessor'

/**
 * Addressed Agent turns in a group conversation (adea-ai/adea#1179).
 *
 * The server owns the truth: one durable row per (trigger message, Agent, dispatch revision). This module
 * keeps the client's copy convergent with it. Every path that can deliver a turn (the address response, a
 * cancel response, a reconnect replay, a second tab's replay, a retried request) is folded through the
 * same `foldAddressedTurns`, which is idempotent, order-insensitive for state and never regresses a turn.
 */

export const addressedTurnQueryKeys = {
  // Under the channel prefix so a workspace release and channel events drop and refresh it.
  list: (workspaceId: string, channelId: string) =>
    ['workspaces', workspaceId, 'channels', channelId, 'addressed-turns'] as const,
}

/** Orders reads so an older answer cannot overwrite a newer one's verdict on access. */
let readClock = 0

/** Pages one replay read may walk (200 turns each) before it gives up and reports an incomplete read. */
export const ADDRESSED_TURN_REPLAY_PAGE_CAP = 25
const ADDRESSED_TURN_PAGE_SIZE = 200

/** How soon live turns are read again after a read that found something new. */
export const ADDRESSED_TURN_LIVE_REFETCH_INTERVAL_MS = 3_000
/** The slowest that live turns are read again: nothing has changed for a while, or a read failed. */
export const ADDRESSED_TURN_QUIET_REFETCH_INTERVAL_MS = 30_000

/** A turn can still change: it was claimed or dispatched and has no outcome yet. */
export function isLiveAddressedTurn(turn: Pick<ApiAddressedTurn, 'state'>): boolean {
  return turn.state === 'claimed' || turn.state === 'dispatching'
}

/**
 * A turn that was recorded but never admitted: nothing has started for it. `dispatched` becomes true
 * only when a lead-turn intent is bound, so a claim that stays undispatched is the "not the lead" case.
 */
export function isUnstartedAddressedTurn(
  turn: Pick<ApiAddressedTurn, 'dispatched' | 'state'>
): boolean {
  return turn.state === 'claimed' && !turn.dispatched
}

/**
 * How long until the turns are read again, or false with none live. The channel's events (a message,
 * an answer) read them at once, so this only catches what has no event. Every read costs the hosted
 * database's daily quota, so the wait doubles while nothing changes, from 3 to 30 seconds: a turn
 * that runs for long, waits for a person or never ends must not be read every three seconds for as
 * long as a window is open.
 */
export function addressedTurnRefetchInterval(
  replay: Pick<AddressedTurnReplay, 'turns' | 'unchangedReads'> | undefined,
  failed = false
): number | false {
  if (!replay?.turns.some(isLiveAddressedTurn)) return false
  const wait = failed
    ? ADDRESSED_TURN_QUIET_REFETCH_INTERVAL_MS
    : Math.min(
        ADDRESSED_TURN_LIVE_REFETCH_INTERVAL_MS * 2 ** Math.min(replay.unchangedReads ?? 0, 10),
        ADDRESSED_TURN_QUIET_REFETCH_INTERVAL_MS
      )
  // Nobody has touched the page for ten minutes: ten times slower, as every other list.
  return pageIdle() ? wait * 10 : wait
}

const STATE_RANK: Readonly<Record<ApiAddressedTurnState, number>> = {
  claimed: 0,
  dispatching: 1,
  // Terminal states outrank every live state. One still moves: a superseded turn whose run had
  // finished is answered after all (`advanceAddressedTurn`).
  responded: 2,
  superseded: 2,
  cancelled: 2,
  failed: 2,
}

/**
 * Picks the more advanced of two copies of the same turn. A later state wins; at an equal state the later
 * `updatedAt` wins; a full tie keeps the copy already held. A stale replay can therefore never turn a
 * cancelled or answered turn back into a live one, and an old copy of a live turn can never overwrite a
 * newer one.
 */
export function advanceAddressedTurn(held: ApiAddressedTurn, incoming: ApiAddressedTurn) {
  const rank = STATE_RANK[incoming.state] - STATE_RANK[held.state]
  if (rank !== 0) return rank > 0 ? incoming : held
  if (incoming.state !== held.state && STATE_RANK[incoming.state] === 2)
    return held.state === 'superseded' && incoming.state === 'responded' ? incoming : held
  if (incoming.updatedAt > held.updatedAt) return incoming
  if (incoming.updatedAt < held.updatedAt) return held
  // Same state, same instant: prefer the copy that knows more (the answer, the owner's intent).
  const heldKnows = Number(held.responseMessageId !== null) + Number(held.leadTurnIntentId !== null)
  const incomingKnows =
    Number(incoming.responseMessageId !== null) + Number(incoming.leadTurnIntentId !== null)
  return incomingKnows > heldKnows ? incoming : held
}

/** The server's own order: creation time, then id. Used only to place a turn the server has not listed. */
export function compareAddressedTurns(left: ApiAddressedTurn, right: ApiAddressedTurn): number {
  if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? -1 : 1
  if (left.id !== right.id) return left.id < right.id ? -1 : 1
  return 0
}

/**
 * Folds turns into the held list. Identity is the causal ID (`turn:<message>:<agent>:<revision>`), which
 * is exactly the server's "at most one response per message, Agent and revision" key, so a duplicate
 * request, a retried response and a replay of the same turn all land on one row. Held order is kept; a
 * new turn is placed in `(createdAt, id)` order.
 */
export function foldAddressedTurns(
  held: readonly ApiAddressedTurn[],
  incoming: readonly ApiAddressedTurn[]
): readonly ApiAddressedTurn[] {
  const result = [...held]
  const index = new Map(result.map((turn, position) => [turn.causalId, position]))
  for (const turn of incoming) {
    const position = index.get(turn.causalId)
    if (position !== undefined) {
      result[position] = advanceAddressedTurn(result[position]!, turn)
      continue
    }
    let insertAt = result.length
    while (insertAt > 0 && compareAddressedTurns(turn, result[insertAt - 1]!) < 0) insertAt -= 1
    result.splice(insertAt, 0, turn)
    // Only the turns after the insertion point moved. A replay arrives in order, so nearly every
    // turn is appended and nothing moves; walking the whole index per turn made a capped
    // 5,000-turn replay quadratic (about 120 ms on every poll).
    for (let at = insertAt; at < result.length; at += 1) index.set(result[at]!.causalId, at)
  }
  return result
}

/**
 * Applies one complete replay (the server's committed order) to the held list. The replay is
 * authoritative for which turns this reader may see, and for their order. `heldAtStart` is the causal ids
 * held when the read began: a held turn the replay omits was committed before the read, so its absence is
 * the answer (a withdrawn audience, a withheld trigger, history gone) and it is dropped, an empty replay
 * included. Only a turn folded in while the read was running is kept: it can have committed after the
 * server answered, and the next read settles it.
 */
export function applyAddressedTurnReplay(
  held: readonly ApiAddressedTurn[],
  replay: readonly ApiAddressedTurn[],
  heldAtStart: ReadonlySet<string>
): readonly ApiAddressedTurn[] {
  const heldByCausalId = new Map(held.map((turn) => [turn.causalId, turn]))
  const listed = new Set<string>()
  const result: ApiAddressedTurn[] = []
  for (const turn of replay) {
    if (listed.has(turn.causalId)) continue
    listed.add(turn.causalId)
    const known = heldByCausalId.get(turn.causalId)
    result.push(known ? advanceAddressedTurn(known, turn) : turn)
  }
  const arrivedDuringRead = held.filter(
    (turn) => !listed.has(turn.causalId) && !heldAtStart.has(turn.causalId)
  )
  // A response received during the read may have committed before its listed
  // rows. Insert it in the server's order instead of assuming it is newest.
  // The replay already built the final ordered array if nothing arrived during the read.
  if (arrivedDuringRead.length === 0) return result
  return foldAddressedTurns(result, arrivedDuringRead)
}

export type AddressedTurnReplay = Readonly<{
  /** Every page said its turns are only ever added to, so the next read may start behind settled ones. */
  appendOnly?: boolean
  /** Always the audience epoch the read ran under, so a read from a replaced audience is discarded. */
  conversationAudienceEpoch: number
  /** False when the read was capped or the order of mid-read arrivals needs a fresh replay. */
  complete: boolean
  /**
   * The causal ids the cache held when this read began. Only meaningful on a fresh read: it is what
   * lets a complete replay drop a held turn it omits while keeping one that arrived mid-read.
   */
  heldAtStart: readonly string[]
  turns: readonly ApiAddressedTurn[]
  /**
   * The server answered that this reader can no longer read the conversation (401, 403 or the uniform
   * 404). The turns are then gone from the client, not kept: a transient failure keeps them, this does not.
   */
  unavailable?: boolean
  /** Order in which reads began (this module's counter); set on a fresh read. */
  readSeq?: number
  /** How many reads in a row, up to this one, answered the turns already held. */
  unchangedReads?: number
  /**
   * On an unavailable cache: reads that began at or before this point cannot restore turns, only a read
   * that began after the denial was recorded can. Set when the denial is written.
   */
  fencedBefore?: number
}>

/**
 * An answer that says the reader's access is gone, as against one that says nothing (a 503, a dropped
 * connection). The server answers every authority failure with the same 404, so a revoked reader whose
 * revocation event has not arrived yet learns it here.
 */
export function isAddressedTurnAccessLost(error: unknown): boolean {
  const status =
    typeof error === 'object' && error !== null && 'status' in error
      ? Number((error as { status: unknown }).status)
      : undefined
  return status === 401 || status === 403 || status === 404
}

/**
 * The held turns the next read need not ask for again: those before the first one that can still
 * change (it is live, or its answer has not been named yet), in a list that is only ever added to.
 * With nothing live the whole list is read, as after an event.
 */
export function settledTurnsBefore(
  held: AddressedTurnReplay | undefined
): readonly ApiAddressedTurn[] {
  if (!held?.appendOnly || !held.complete || !held.turns.some(isLiveAddressedTurn)) return []
  const open = held.turns.findIndex(
    (turn) =>
      isLiveAddressedTurn(turn) || (turn.state === 'responded' && turn.responseMessageId === null)
  )
  return held.turns.slice(0, open)
}

/** Reads the channel's turns in committed order: every page from the start, or behind `settled`. */
export async function replayAddressedTurns(
  client: Pick<AgentHqApiClient, 'listAddressedTurns'>,
  workspaceId: string,
  channelId: string,
  options: Readonly<{
    heldAtStart?: readonly string[]
    pageCap?: number
    pageSize?: number
    settled?: readonly ApiAddressedTurn[]
  }> = {}
): Promise<Pick<AddressedTurnReplay, 'appendOnly' | 'complete' | 'heldAtStart' | 'turns'>> {
  const heldAtStart = options.heldAtStart ?? []
  const pageCap = options.pageCap ?? ADDRESSED_TURN_REPLAY_PAGE_CAP
  const limit = options.pageSize ?? ADDRESSED_TURN_PAGE_SIZE
  const turns: ApiAddressedTurn[] = [...(options.settled ?? [])]
  let after = turns.at(-1)?.id
  for (let page = 0; page < pageCap; page += 1) {
    const result = await client.listAddressedTurns(workspaceId, channelId, {
      ...(after ? { after } : {}),
      limit,
    })
    turns.push(...result.turns)
    if (result.nextAfter === null)
      return { appendOnly: result.appendOnly, complete: true, heldAtStart, turns }
    // A cursor that does not advance would loop forever; treat it as an unfinished read.
    if (result.nextAfter === after) return { complete: false, heldAtStart, turns }
    after = result.nextAfter
  }
  return { complete: false, heldAtStart, turns }
}

/**
 * The cache write rule: a complete replay is authoritative for listing; anything else only advances.
 * A denial (401, 403, the uniform 404) is a hard reset: nothing held survives it, not even a turn that
 * arrived while the denied read ran. While denied, only a read that began after the denial was recorded
 * may restore turns; an older read's answer is dropped.
 */
export function foldAddressedTurnCache(
  held: unknown,
  next: unknown
): AddressedTurnReplay | undefined {
  const incoming = next as AddressedTurnReplay | undefined
  const current = held as AddressedTurnReplay | undefined
  if (incoming?.unavailable)
    return {
      ...incoming,
      complete: true,
      fencedBefore: readClock,
      turns: [],
    }
  if (!incoming || !current) return incoming
  // A page from another audience says nothing about this one's turns.
  if (current.conversationAudienceEpoch !== incoming.conversationAudienceEpoch) return incoming
  if (current.unavailable && (incoming.readSeq ?? 0) <= (current.fencedBefore ?? readClock))
    return current
  const heldAtStart = new Set(incoming.heldAtStart)
  const listed = new Set(incoming.turns.map((turn) => turn.causalId))
  const arrivals = current.turns.filter(
    (turn) => !listed.has(turn.causalId) && !heldAtStart.has(turn.causalId)
  )
  // The API serializes PostgreSQL timestamps to milliseconds. Equal displayed
  // times may conceal different microseconds, so only a fresh server replay
  // can establish the relative order of an omitted mid-read arrival.
  const times = new Set(incoming.turns.map((turn) => turn.createdAt))
  let ambiguousOrder = false
  for (const arrival of arrivals) {
    if (times.has(arrival.createdAt)) ambiguousOrder = true
    times.add(arrival.createdAt)
  }
  const turns = incoming.complete
    ? applyAddressedTurnReplay(current.turns, incoming.turns, heldAtStart)
    : foldAddressedTurns(current.turns, incoming.turns)
  // Only a read (it carries a number) can find nothing new; an answer to a request starts over.
  const unchanged = incoming.readSeq !== undefined && sameAddressedTurns(current.turns, turns)
  return {
    appendOnly: incoming.appendOnly,
    complete: incoming.complete && !ambiguousOrder,
    conversationAudienceEpoch: incoming.conversationAudienceEpoch,
    heldAtStart: incoming.heldAtStart,
    unavailable: false,
    unchangedReads: unchanged ? (current.unchangedReads ?? 0) + 1 : 0,
    turns,
  }
}

const sameAddressedTurns = (held: readonly ApiAddressedTurn[], next: readonly ApiAddressedTurn[]) =>
  held.length === next.length &&
  held.every((turn, index) => {
    const other = next[index]!
    return (
      turn.causalId === other.causalId &&
      turn.state === other.state &&
      turn.dispatched === other.dispatched &&
      turn.updatedAt === other.updatedAt &&
      turn.leadTurnIntentId === other.leadTurnIntentId &&
      turn.responseMessageId === other.responseMessageId
    )
  })

export const addressedTurnQueryOptions = {
  list: (client: AgentHqApiClient, workspaceId?: string, channelId?: string) => ({
    queryKey: addressedTurnQueryKeys.list(workspaceId ?? '', channelId ?? ''),
    queryFn: async ({
      client: queryClient,
    }: {
      client: QueryClient
    }): Promise<AddressedTurnReplay> => {
      readClock += 1
      const readSeq = readClock
      const conversationAudienceEpoch = audienceEpochNow(workspaceId)
      const held = queryClient.getQueryData<AddressedTurnCache>(
        addressedTurnQueryKeys.list(workspaceId!, channelId!)
      )
      const current =
        held?.conversationAudienceEpoch === conversationAudienceEpoch ? held : undefined
      const heldAtStart = current?.turns.map(({ causalId }) => causalId) ?? []
      try {
        const replay = await replayAddressedTurns(client, workspaceId!, channelId!, {
          heldAtStart,
          settled: settledTurnsBefore(current),
        })
        return { ...replay, conversationAudienceEpoch, readSeq }
      } catch (error) {
        if (!isAddressedTurnAccessLost(error)) throw error
        // Access is gone: an authoritative empty answer, so nothing held for it lingers.
        return {
          complete: true,
          conversationAudienceEpoch,
          heldAtStart,
          readSeq,
          turns: [],
          unavailable: true,
        }
      }
    },
    enabled: Boolean(workspaceId && channelId),
    // Every write to this cache (a replay, a reconnect, a second refetch, a mutation result) is folded
    // against what is held, so no path can regress a turn or resurrect a turn the reader lost.
    structuralSharing: foldAddressedTurnCache,
    refetchOnReconnect: true,
    refetchOnWindowFocus: true,
    // Reads never start work, so polling live turns is safe; it stops the moment none are live.
    refetchInterval: (query: {
      state: { data: AddressedTurnReplay | undefined; status?: string }
    }) => addressedTurnRefetchInterval(query.state.data, query.state.status === 'error'),
  }),
}

type AddressedTurnCache = AddressedTurnReplay | undefined

/**
 * Folds one turn that arrived on its own (an address or cancel response) into the held replay. A held
 * list from another audience is left alone: the refetch that follows replaces it.
 */
export function foldTurnIntoReplay(
  current: AddressedTurnCache,
  turn: ApiAddressedTurn,
  audienceEpoch: number
): AddressedTurnCache {
  if (current && current.conversationAudienceEpoch !== audienceEpoch) return current
  // A response that lands after access was denied is older than the denial: it restores nothing, and
  // only a fresh authorized read clears the denial.
  if (current?.unavailable) return current
  const alreadyListed = current?.turns.some((entry) => entry.causalId === turn.causalId)
  const ambiguousOrder =
    !alreadyListed && current?.turns.some((entry) => entry.createdAt === turn.createdAt)
  return {
    appendOnly: current?.appendOnly,
    complete: (current?.complete ?? false) && !ambiguousOrder,
    conversationAudienceEpoch: audienceEpoch,
    heldAtStart: current?.heldAtStart ?? [],
    unavailable: false,
    turns: foldAddressedTurns(current?.turns ?? [], [turn]),
  }
}

/** Folds mutation results into the cache without waiting for the next replay. */
function foldIntoCache(
  queryClient: QueryClient,
  workspaceId: string,
  channelId: string,
  turn: ApiAddressedTurn
) {
  const key = addressedTurnQueryKeys.list(workspaceId, channelId)
  queryClient.setQueryData<AddressedTurnCache>(key, (current) =>
    foldTurnIntoReplay(current, turn, audienceEpochNow(workspaceId))
  )
}

export const addressedTurnMutationOptions = {
  address: (
    client: AgentHqApiClient,
    queryClient: QueryClient,
    workspaceId: string,
    channelId: string
  ) => ({
    mutationFn: (input: ApiAddressedTurnInput) => client.addressTurn(workspaceId, channelId, input),
    onMutate: () => ({ audienceEpoch: audienceEpochNow(workspaceId) }),
    onSuccess: async (
      result: ApiAddressedTurnResponse,
      _variables: unknown,
      context?: { audienceEpoch: number }
    ) => {
      if (context?.audienceEpoch !== audienceEpochNow(workspaceId)) return
      foldIntoCache(queryClient, workspaceId, channelId, result.turn)
      await queryClient.invalidateQueries({
        queryKey: addressedTurnQueryKeys.list(workspaceId, channelId),
      })
    },
  }),
  cancel: (
    client: AgentHqApiClient,
    queryClient: QueryClient,
    workspaceId: string,
    channelId: string
  ) => ({
    mutationFn: (turnId: string) => client.cancelAddressedTurn(workspaceId, channelId, turnId),
    onMutate: () => ({ audienceEpoch: audienceEpochNow(workspaceId) }),
    onSuccess: async (
      result: ApiAddressedTurnCancelResponse,
      _variables: unknown,
      context?: { audienceEpoch: number }
    ) => {
      if (context?.audienceEpoch !== audienceEpochNow(workspaceId)) return
      foldIntoCache(queryClient, workspaceId, channelId, result.turn)
      await queryClient.invalidateQueries({
        queryKey: addressedTurnQueryKeys.list(workspaceId, channelId),
      })
    },
    // A refused cancel (already answered, superseded) is a fact about the turn: read it back.
    onError: async () => {
      await queryClient.invalidateQueries({
        queryKey: addressedTurnQueryKeys.list(workspaceId, channelId),
      })
    },
  }),
}

/** The group's addressed turns in committed order. A cache from a replaced audience is not served. */
export function useAddressedTurnsQuery(
  client: AgentHqApiClient,
  workspaceId: MaybeAccessor<string | undefined>,
  channelId: MaybeAccessor<string | undefined>,
  options: Readonly<{ enabled?: MaybeAccessor<boolean> }> = {}
) {
  return useQuery(() => {
    const base = addressedTurnQueryOptions.list(
      client,
      resolveAccessor(workspaceId),
      resolveAccessor(channelId)
    )
    const enabled = options.enabled === undefined ? true : resolveAccessor(options.enabled)
    return { ...base, enabled: base.enabled && enabled }
  })
}

export function useAddressTurnMutation(
  client: MaybeAccessor<AgentHqApiClient>,
  workspaceId: MaybeAccessor<string>,
  channelId: MaybeAccessor<string>
) {
  const queryClient = useQueryClient()
  return useMutation(() =>
    addressedTurnMutationOptions.address(
      resolveAccessor(client),
      queryClient,
      resolveAccessor(workspaceId),
      resolveAccessor(channelId)
    )
  )
}

export function useCancelAddressedTurnMutation(
  client: MaybeAccessor<AgentHqApiClient>,
  workspaceId: MaybeAccessor<string>,
  channelId: MaybeAccessor<string>
) {
  const queryClient = useQueryClient()
  return useMutation(() =>
    addressedTurnMutationOptions.cancel(
      resolveAccessor(client),
      queryClient,
      resolveAccessor(workspaceId),
      resolveAccessor(channelId)
    )
  )
}
