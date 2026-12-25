// `dev.session.steer` (adea#451): the host side of steering a running coding agent.
//
// The host is the one authority for a steer, so hosted, local and paired clients read the same
// record. Each session generation keeps a bounded ledger of commands by the client's stable
// command id; the text lives only in memory, and only the id, a digest and the outcome reach disk,
// so a retry after a reconnect or a host restart replays the outcome instead of sending twice.
// A restart never sends: what was still held is `lost`, and a hand-off it cut short is `unknown`.
//
// What happens to a steer is decided by the run's adapter and shown before anything is sent:
// - `immediate`: the harness takes the text inside the running turn (Codex app-server
//   `turn/steer`, bound to the turn id the person saw);
// - `next_turn`: the host holds it and hands it to the same run, over the same structured
//   connection, at that turn's end, once (Claude Code stream-json and other structured lanes);
// - `unsupported`: no structured way exists. A TUI is never typed into as a fallback.
//
// Ordering: one session's commands run one at a time in arrival order, and a command whose
// sequence is older than one already taken is `superseded`, never delivered late. Stop, a new
// generation or the run ending supersedes what was still held. A command for a turn that already
// ended fails `turn_ended` and offers the next turn; it is never moved to another run or turn.
// A steer carries text only: the run keeps its profile, account and permissions.
import { createHash } from 'node:crypto'
import { join } from 'node:path'

import type { HarnessRun } from '../../../../../../packages/types/src/dev-runtime'
import {
  decodeSteerRequest,
  decodeSteerRestoredOutcome,
  STEER_COMMANDS_RETAINED,
  steerTextBytes,
  type SteerCapability,
  type SteerCommand,
  type SteerFailure,
  type SteerMode,
  type SteerRequest,
  type SteerRestoredOutcome,
  type SteerSnapshot,
  type SteerSupersededBy,
  type SteerTarget,
  type SteerUnsupportedReason,
} from '../../../../../../packages/types/src/dev-runtime-steer'
import { createDurableJsonStore } from '../host-store'
import { RUN_TERMINAL_STATES } from './status'

export type SteerDelivery = Readonly<{ ok: true }> | Readonly<{ ok: false; failure: SteerFailure }>

/** How one harness takes a correction. Adapters never type into a terminal. */
export type SteerAdapter = Readonly<{
  id: string
  /** What a steer would do for this run now. Only `immediate` and `next_turn` are ever sent. */
  mode: SteerMode
  /** The turn the run is working on, by an id that changes with every turn; absent between turns. */
  activeTurn(run: HarnessRun): string | undefined
  /** `immediate`: hand the text to the named turn, or say why it was not taken. */
  steer?(input: {
    run: HarnessRun
    turnId: string
    text: string
    signal: AbortSignal
  }): Promise<SteerDelivery>
  /** `next_turn`: hand the text to the run at an input boundary, as a new turn of the same run. */
  deliverNextTurn?(input: {
    run: HarnessRun
    commandId: string
    text: string
    signal: AbortSignal
  }): Promise<SteerDelivery>
}>

export type SteerAdapterLookup =
  | SteerAdapter
  | Readonly<{
      unsupported: Extract<SteerUnsupportedReason, 'adapter_unsupported' | 'not_connected'>
    }>

type SessionFacts = Readonly<{ generation: number; archived: boolean; activeHarnessRunId?: string }>

type Held = {
  command: SteerCommand
  digest: string
  target: SteerTarget
  /** Set on disk before the adapter is called, so a restart from there on is never `lost`. */
  handoff: boolean
}

/** A command whose text is gone: restored from disk, or trimmed from a full ledger. */
type Settled = Readonly<{
  digest: string
  outcome: SteerRestoredOutcome
  /** Taken before this host started, so clients are shown it without asking. */
  beforeRestart: boolean
}>

type Ledger = {
  runtimeSessionId: string
  generation: number
  highestSequence: number
  held: Held[]
  /** By command id, oldest first. Replayed, never sent. */
  settled: Map<string, Settled>
}

type StoredLedger = Readonly<{
  runtimeSessionId: string
  generation: number
  highestSequence: number
  /** `outcome` is absent in records an earlier build wrote. */
  seen: readonly Readonly<{ commandId: string; digest: string; outcome?: unknown }>[]
}>

/** Ledgers kept on disk; the oldest drop first. */
const STORED_LEDGERS_MAX = 64
const DELIVERY_TIMEOUT_MS = 5_000

/** What the disk says of a command now: what a host that restarts here will report. */
function outcomeOf({ command, handoff }: Held): SteerRestoredOutcome {
  const { commandId, mode, state, failure, supersededBy } = command
  if (state === 'accepted') return { commandId, mode, state: handoff ? 'unknown' : 'lost' }
  if (state === 'failed')
    return failure === undefined || failure === 'ambiguous'
      ? { commandId, mode, state: 'unknown' }
      : { commandId, mode, state, failure }
  return { commandId, mode, state, ...(supersededBy !== undefined ? { supersededBy } : {}) }
}

/** A record with no outcome, or one this build cannot read, is unknown; never unsent. */
function restoreOutcome(seen: StoredLedger['seen'][number]): SteerRestoredOutcome {
  try {
    const outcome = decodeSteerRestoredOutcome(seen.outcome, 'steer.stored')
    if (outcome.commandId === seen.commandId) return outcome
  } catch {
    // Unknown, below.
  }
  return { commandId: seen.commandId, state: 'unknown' }
}

const error = (code: string, message: string): never => {
  throw { code, retryable: false, message }
}

function sameTarget(run: HarnessRun, target: SteerTarget): boolean {
  return (
    run.id === target.harnessRunId &&
    run.installationId === target.harnessInstallationId &&
    run.agentProfile.id === target.agentProfileId &&
    run.agentProfile.version === target.agentProfileVersion &&
    run.providerProfileId === target.providerProfileId
  )
}

function targetFor(run: HarnessRun, turnId: string): SteerTarget {
  return {
    harnessRunId: run.id,
    harnessInstallationId: run.installationId,
    agentProfileId: run.agentProfile.id,
    agentProfileVersion: run.agentProfile.version,
    ...(run.providerProfileId !== undefined ? { providerProfileId: run.providerProfileId } : {}),
    turnId,
  }
}

function digestOf(request: Extract<SteerRequest, { action: 'send' }>): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        request.runtimeSessionId,
        request.expectedGeneration,
        request.commandId,
        request.sequence,
        request.mode,
        request.text,
        request.target,
      ])
    )
    .digest('hex')
}

export function steerStorageFile(dataDir: string, scopeKey: string): string {
  const digest = createHash('sha256').update(scopeKey).digest('hex')
  return join(dataDir, 'dev-runtime', 'harness', 'steer', `${digest}.json`)
}

/** Re-admits the caller's channel; may return a synchronous fence to call right before effects. */
type Authorize = () => unknown

export type SteerCoordinator = Readonly<{
  /** One `dev.session.steer` body; `authorize` re-checks the channel right before any effect. */
  execute(body: unknown, options?: { authorize?: Authorize }): Promise<SteerSnapshot>
  /** Every observed run change: hands held next-turn steers on, or supersedes them. */
  observeRun(run: HarnessRun): void
  /** Settles once every delivery started so far has (tests and shutdown). */
  idle(): Promise<void>
}>

export function createSteerCoordinator(input: {
  resolveSession(runtimeSessionId: string): SessionFacts | undefined
  run(harnessRunId: string): HarnessRun | undefined
  adapterFor(run: HarnessRun): SteerAdapterLookup
  /** Where outcomes are kept across restarts; absent keeps them in memory only. */
  storageFile?: string
  deliveryTimeoutMs?: number
}): SteerCoordinator {
  const timeoutMs = input.deliveryTimeoutMs ?? DELIVERY_TIMEOUT_MS
  const ledgers = new Map<string, Ledger>()
  const locks = new Map<string, Promise<unknown>>()
  const flights = new Set<Promise<unknown>>()
  /** Runs whose input boundary a next-turn delivery is using, by run id and version. */
  const boundaries = new Map<string, number>()
  const store = input.storageFile
    ? createDurableJsonStore<StoredLedger>({
        file: input.storageFile,
        schemaVersion: 1,
        label: 'steer outcomes',
        onNewer: 'replace',
      })
    : undefined

  const key = (runtimeSessionId: string, generation: number) =>
    JSON.stringify([runtimeSessionId, generation])

  if (store) {
    for (const stored of store.load().records) {
      ledgers.set(key(stored.runtimeSessionId, stored.generation), {
        runtimeSessionId: stored.runtimeSessionId,
        generation: stored.generation,
        highestSequence: stored.highestSequence,
        held: [],
        settled: new Map(
          stored.seen.map((seen) => [
            seen.commandId,
            { digest: seen.digest, outcome: restoreOutcome(seen), beforeRestart: true },
          ])
        ),
      })
    }
  }

  function persist(): void {
    if (!store) return
    const records = [...ledgers.values()]
      .slice(-STORED_LEDGERS_MAX)
      .map((ledger): StoredLedger => ({
        runtimeSessionId: ledger.runtimeSessionId,
        generation: ledger.generation,
        highestSequence: ledger.highestSequence,
        seen: [
          ...[...ledger.settled].map(([commandId, { digest, outcome }]) => ({
            commandId,
            digest,
            outcome,
          })),
          ...ledger.held.map((held) => ({
            commandId: held.command.commandId,
            digest: held.digest,
            outcome: outcomeOf(held),
          })),
        ].slice(-STEER_COMMANDS_RETAINED * 4),
      }))
    store.save(records)
  }

  function ledgerFor(runtimeSessionId: string, generation: number): Ledger {
    const id = key(runtimeSessionId, generation)
    let ledger = ledgers.get(id)
    if (!ledger) {
      ledger = { runtimeSessionId, generation, highestSequence: -1, held: [], settled: new Map() }
      ledgers.set(id, ledger)
      while (ledgers.size > STORED_LEDGERS_MAX) ledgers.delete(ledgers.keys().next().value!)
    }
    return ledger
  }

  function settle(
    held: Held,
    state: 'delivered' | 'superseded' | 'failed',
    detail?: { failure?: SteerFailure; supersededBy?: SteerSupersededBy }
  ): void {
    if (held.command.state !== 'accepted') return
    const {
      failure: _failure,
      supersededBy: _superseded,
      nextTurnOffered: _offer,
      ...rest
    } = held.command
    held.command = {
      ...rest,
      state,
      ...(state === 'failed' && detail?.failure ? { failure: detail.failure } : {}),
      ...(state === 'failed' && detail?.failure === 'turn_ended'
        ? { nextTurnOffered: true as const }
        : {}),
      ...(state === 'superseded' && detail?.supersededBy
        ? { supersededBy: detail.supersededBy }
        : {}),
    }
  }

  /** Bounded retention: settled commands drop oldest-first; held ones are never dropped. */
  function trim(ledger: Ledger): void {
    while (ledger.held.length > STEER_COMMANDS_RETAINED) {
      const index = ledger.held.findIndex((held) => held.command.state !== 'accepted')
      if (index < 0) error('limit_exceeded', 'too many corrections are waiting for this turn')
      const [dropped] = ledger.held.splice(index, 1)
      ledger.settled.set(dropped!.command.commandId, {
        digest: dropped!.digest,
        outcome: outcomeOf(dropped!),
        beforeRestart: false,
      })
    }
  }

  /** What a steer would do for the session now, and the target a send would be bound to. */
  function live(
    runtimeSessionId: string,
    session: SessionFacts
  ): {
    capability: SteerCapability
    run?: HarnessRun
    adapter?: SteerAdapter
    target?: SteerTarget
  } {
    if (session.archived) return { capability: { mode: 'unsupported', reason: 'archived' } }
    const run = session.activeHarnessRunId ? input.run(session.activeHarnessRunId) : undefined
    if (
      !run ||
      run.runtimeSessionId !== runtimeSessionId ||
      run.alongside === true ||
      RUN_TERMINAL_STATES.includes(run.state)
    )
      return { capability: { mode: 'unsupported', reason: 'no_active_run' } }
    const adapter = input.adapterFor(run)
    if ('unsupported' in adapter)
      return { capability: { mode: 'unsupported', reason: adapter.unsupported }, run }
    if (run.state === 'awaiting_approval')
      return {
        capability: { mode: 'unsupported', adapter: adapter.id, reason: 'awaiting_approval' },
        run,
        adapter,
      }
    const turnId = adapter.activeTurn(run)
    if (turnId === undefined)
      return {
        capability: { mode: 'unsupported', adapter: adapter.id, reason: 'turn_not_running' },
        run,
        adapter,
      }
    return {
      capability: { mode: adapter.mode, adapter: adapter.id },
      run,
      adapter,
      target: targetFor(run, turnId),
    }
  }

  /** `replayed` is a command the caller resent: its outcome is always in the answer. */
  function snapshot(
    runtimeSessionId: string,
    generation: number,
    replayed?: string
  ): SteerSnapshot {
    const session = input.resolveSession(runtimeSessionId)
    const now = session
      ? live(runtimeSessionId, session)
      : { capability: { mode: 'unsupported', reason: 'no_active_run' } as SteerCapability }
    const ledger = ledgers.get(key(runtimeSessionId, generation))
    const again = replayed !== undefined ? ledger?.settled.get(replayed) : undefined
    const outcomes = [
      ...[...(ledger?.settled.values() ?? [])]
        .filter((entry) => entry.beforeRestart && entry !== again)
        .slice(again ? 1 - STEER_COMMANDS_RETAINED : -STEER_COMMANDS_RETAINED),
      ...(again ? [again] : []),
    ].map((entry) => entry.outcome)
    return {
      schemaVersion: 1,
      runtimeSessionId,
      generation,
      capability: now.capability,
      ...(now.target ? { target: now.target } : {}),
      commands: (ledger?.held ?? []).map((held) => held.command),
      ...(ledger && outcomes.length > 0
        ? { restored: { highestSequence: ledger.highestSequence, outcomes } }
        : {}),
    }
  }

  /** Older generations of this session can no longer take anything they held. */
  function retireOlderGenerations(runtimeSessionId: string, generation: number): void {
    for (const ledger of ledgers.values()) {
      if (ledger.runtimeSessionId !== runtimeSessionId || ledger.generation >= generation) continue
      for (const held of ledger.held) settle(held, 'superseded', { supersededBy: 'stopped' })
    }
  }

  async function withTimeout(
    deliver: (signal: AbortSignal) => Promise<SteerDelivery>
  ): Promise<SteerDelivery> {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timedOut = new Promise<SteerDelivery>((resolve) => {
      timer = setTimeout(() => {
        controller.abort()
        resolve({ ok: false, failure: 'ambiguous' })
      }, timeoutMs)
    })
    try {
      return await Promise.race([
        deliver(controller.signal).catch((): SteerDelivery => ({
          ok: false,
          failure: 'ambiguous',
        })),
        timedOut,
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  function locked<T>(runtimeSessionId: string, work: () => Promise<T>): Promise<T> {
    const previous = locks.get(runtimeSessionId) ?? Promise.resolve()
    const next = previous.then(work, work)
    const tail = next.catch(() => undefined)
    locks.set(runtimeSessionId, tail)
    void tail.then(() => {
      if (locks.get(runtimeSessionId) === tail) locks.delete(runtimeSessionId)
    })
    return next
  }

  function track<T>(work: Promise<T>): Promise<T> {
    flights.add(work)
    void work.finally(() => flights.delete(work)).catch(() => undefined)
    return work
  }

  async function send(
    request: Extract<SteerRequest, { action: 'send' }>,
    authorize: Authorize
  ): Promise<SteerSnapshot> {
    // Channel, expiry and scope admission precede replay and every effect.
    const fence = await authorize()
    const session = input.resolveSession(request.runtimeSessionId)
    if (!session) error('not_found', 'runtime session not found')
    if (session!.generation !== request.expectedGeneration)
      error('stale_generation', 'the session moved to another generation')
    retireOlderGenerations(request.runtimeSessionId, request.expectedGeneration)
    const ledger = ledgerFor(request.runtimeSessionId, request.expectedGeneration)
    const digest = digestOf(request)
    // A resend of a command the host already took replays what happened to it.
    const known = ledger.held.find((held) => held.command.commandId === request.commandId)
    const taken = known ?? ledger.settled.get(request.commandId)
    if (taken) {
      if (taken.digest !== digest)
        error('idempotency_conflict', 'this command id was already used for another correction')
      return snapshot(request.runtimeSessionId, request.expectedGeneration, request.commandId)
    }
    const bytes = steerTextBytes(request.text)
    // A run of another session is never a target here, whatever this session runs now.
    const named = input.run(request.target.harnessRunId)
    if (named && named.runtimeSessionId !== request.runtimeSessionId)
      error('identity_mismatch', 'the steer names a run of another session')
    const now = live(request.runtimeSessionId, session!)
    const held: Held = {
      digest,
      target: request.target,
      handoff: false,
      command: {
        commandId: request.commandId,
        sequence: request.sequence,
        mode: request.mode,
        harnessRunId: request.target.harnessRunId,
        turnId: request.target.turnId,
        text: request.text,
        bytes,
        state: 'accepted',
      },
    }
    const record = () => {
      ledger.held.push(held)
      trim(ledger)
      persist()
    }
    // Refusals that are about the command, not the host, are recorded so every client sees them.
    if (!now.run || !sameTarget(now.run, request.target)) {
      if (now.capability.mode === 'unsupported' && now.capability.reason === 'archived')
        error('invalid_state', 'the session is archived')
      record()
      // The same run under another installation or profile is never steered. A run that is gone
      // (or replaced) took its turn with it: the person is offered the next turn instead.
      settle(held, 'failed', {
        failure: now.run?.id === request.target.harnessRunId ? 'target_changed' : 'turn_ended',
      })
      persist()
      return snapshot(request.runtimeSessionId, request.expectedGeneration)
    }
    if (request.sequence <= ledger.highestSequence) {
      record()
      settle(held, 'superseded', { supersededBy: 'newer_steer' })
      persist()
      return snapshot(request.runtimeSessionId, request.expectedGeneration)
    }
    if (now.capability.mode === 'unsupported') {
      if (now.capability.reason === 'turn_not_running') {
        ledger.highestSequence = request.sequence
        record()
        settle(held, 'failed', { failure: 'turn_ended' })
        persist()
        return snapshot(request.runtimeSessionId, request.expectedGeneration)
      }
      error('capability_unavailable', `steer is unavailable: ${now.capability.reason}`)
    }
    if (now.target!.turnId !== request.target.turnId) {
      // The turn the person saw is over and another one is running.
      ledger.highestSequence = request.sequence
      record()
      settle(held, 'failed', { failure: 'turn_ended' })
      persist()
      return snapshot(request.runtimeSessionId, request.expectedGeneration)
    }
    if (now.capability.mode !== request.mode)
      error('invalid_state', 'what a steer does here changed; look again before sending')
    if (typeof fence === 'function') fence()
    ledger.highestSequence = request.sequence
    held.handoff = request.mode === 'immediate'
    record()
    if (request.mode === 'next_turn')
      return snapshot(request.runtimeSessionId, request.expectedGeneration)
    const adapter = now.adapter!
    if (!adapter.steer) error('capability_unavailable', 'this harness cannot be steered now')
    const result = await track(
      withTimeout((signal) =>
        adapter.steer!({ run: now.run!, turnId: request.target.turnId, text: request.text, signal })
      )
    )
    if (result.ok) settle(held, 'delivered')
    else settle(held, 'failed', { failure: result.failure })
    persist()
    return snapshot(request.runtimeSessionId, request.expectedGeneration)
  }

  /** Hands the oldest held next-turn steer for this run to it, at this observed input boundary. */
  function deliverAtBoundary(run: HarnessRun): void {
    const session = input.resolveSession(run.runtimeSessionId)
    if (!session || session.activeHarnessRunId !== run.id || session.archived) return
    const ledger = ledgers.get(key(run.runtimeSessionId, session.generation))
    const next = ledger?.held.find(
      (held) =>
        held.command.state === 'accepted' &&
        held.command.mode === 'next_turn' &&
        held.command.harnessRunId === run.id
    )
    if (!ledger || !next) return
    if (boundaries.get(run.id) === run.version) return
    boundaries.set(run.id, run.version)
    void track(
      locked(run.runtimeSessionId, async () => {
        const current = input.run(run.id)
        const facts = input.resolveSession(run.runtimeSessionId)
        if (
          next.command.state !== 'accepted' ||
          !current ||
          current.version !== run.version ||
          current.state !== 'awaiting_input' ||
          !facts ||
          facts.generation !== ledger.generation ||
          facts.activeHarnessRunId !== run.id ||
          !sameTarget(current, next.target)
        )
          return
        const adapter = input.adapterFor(current)
        if ('unsupported' in adapter || !adapter.deliverNextTurn) {
          settle(next, 'failed', { failure: 'refused' })
          persist()
          return
        }
        next.handoff = true
        try {
          persist()
        } catch {
          // Without that record a restart would call a delivered correction lost, so none is made.
          settle(next, 'failed', { failure: 'refused' })
          return
        }
        const result = await withTimeout((signal) =>
          adapter.deliverNextTurn!({
            run: current,
            commandId: next.command.commandId,
            text: next.command.text,
            signal,
          })
        )
        if (result.ok) settle(next, 'delivered')
        else settle(next, 'failed', { failure: result.failure })
        persist()
      })
    )
  }

  return {
    async execute(body, options = {}) {
      const request = decodeSteerRequest(body)
      if (request.action === 'read') {
        const session = input.resolveSession(request.runtimeSessionId)
        if (!session) error('not_found', 'runtime session not found')
        if (session!.generation !== request.expectedGeneration)
          error('stale_generation', 'the session moved to another generation')
        return snapshot(request.runtimeSessionId, request.expectedGeneration)
      }
      return locked(request.runtimeSessionId, () =>
        send(request, options.authorize ?? (() => undefined))
      )
    },
    observeRun(run) {
      let changed = false
      for (const ledger of ledgers.values()) {
        if (ledger.runtimeSessionId !== run.runtimeSessionId) continue
        for (const held of ledger.held) {
          if (held.command.state !== 'accepted' || held.command.harnessRunId !== run.id) continue
          if (RUN_TERMINAL_STATES.includes(run.state)) {
            settle(held, 'superseded', {
              supersededBy: run.state === 'cancelled' ? 'stopped' : 'run_ended',
            })
            changed = true
          }
        }
      }
      if (changed) persist()
      if (run.state === 'awaiting_input') deliverAtBoundary(run)
    },
    async idle() {
      while (flights.size > 0) await Promise.allSettled(flights)
    },
  }
}
