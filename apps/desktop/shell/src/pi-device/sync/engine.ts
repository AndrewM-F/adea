// The desktop end of encrypted device sync: the rounds that keep this machine in step with the
// workspace's sealed, signed log (adea-ai/adea#1866). What a round sends comes from the publisher
// (publish.ts): session history and artifacts, only of the kinds the person turned on. On the
// coordinating device the rewrapper (rewrap.ts) runs last, sealing live versions' data keys again
// under a rotated content key.
//
// A round pulls the log, delivers what an earlier round queued, sends what is new, and pulls again
// so its own writes are in the view. Nothing the log holds is written to the person's folders.
//
// Every round asks the server, so rounds run only when there is a reason: something new to send
// (looked for on this machine alone), the person coming back to the app, or a wait that grows while
// nothing changes.
//
// Errors are logged as codes only: a path, a file name or a byte of content never reaches a log.
import { DeviceSyncError, type SyncHlc } from '@adea-ai/runtime-gateway-protocol/device-sync'

import {
  DeviceSyncRequestError,
  syncOutboxCounts,
  type createDeviceSync,
} from '@adea-ai/api-client/device-sync'
import { PiSyncPathError } from './paths'
import {
  createPiSyncStateWriter,
  serializePiSyncState,
  readPiSyncState,
  type PiSyncState,
} from './state'
import type { PiSyncPublisher } from './publish'
import type { PiSyncRewrapper } from './rewrap'
import type { PiSyncApproval, PiSyncPhase, PiSyncStatus, PiSyncUsage } from './surface'

/** How often this machine is looked at for something to send, and the shortest wait to pull. */
export const PI_SYNC_INTERVAL_MS = 60_000
/** The longest wait between pulls while nothing changes. */
export const PI_SYNC_IDLE_MAX_MS = 15 * 60_000
/** The longest wait between tries while sync cannot finish (no key yet, an error, a full quota). */
export const PI_SYNC_STUCK_MAX_MS = 5 * 60_000

export type PiSyncClient = Pick<
  ReturnType<typeof createDeviceSync>,
  'clock' | 'putObject' | 'pull' | 'getObject' | 'release' | 'rewrap' | 'contentKeyVersion'
> &
  Partial<
    Pick<
      ReturnType<typeof createDeviceSync>,
      'usage' | 'flush' | 'pending' | 'replayRevoked' | 'ack'
    >
  >

export type PiSyncResult = Readonly<{
  status: 'synced' | 'waiting_for_key' | 'waiting_for_approval' | 'failed' | 'stopped'
  code?: string
}>

export type PiSyncEngineOptions = Readonly<{
  statePath: string
  /** The sync client, given the clock reading this device persisted. */
  client: (hlc: SyncHlc | undefined) => PiSyncClient
  now?: () => Date
  intervalMs?: number
  /** Receives error codes only, never a path or a name. */
  log?: (code: string) => void
  /**
   * Asks the primary device to add this device's key to the keyring, when Adea refuses this device
   * as an author it does not know. Answers the fingerprint the person matches on the primary device.
   */
  requestApproval?: () => Promise<PiSyncApproval | 'manager' | 'refused'>
  /**
   * The copy this device had read was deleted from Adea. The engine has stopped, sent nothing after
   * finding out, and kept its state as it was; `first` when no round of it had finished before.
   */
  onCopyDeleted?: (found: Readonly<{ first: boolean }>) => void
  /** The writers for session history and artifacts. */
  publisher?: Pick<PiSyncPublisher, 'observe' | 'publish' | 'due'>
  /** Rewraps live versions after a content key rotation, each round; on the coordinator only. */
  rewrapper?: Pick<PiSyncRewrapper, 'observe' | 'rewrap'>
  /**
   * Writes a checkpoint of the log at the end of a round on the coordinator, when its gates
   * allow (checkpoint.ts).
   */
  checkpointer?: Readonly<{
    observe(pulled: PulledLog, from: number): void
    write(sync: PiSyncClient): Promise<unknown>
  }>
}>

/** What a pull answered, as the writers that follow the engine's reads see it. */
export type PulledLog = Pick<
  Awaited<ReturnType<PiSyncClient['pull']>>,
  'entries' | 'sealed' | 'cursor' | 'waitingForKey' | 'base'
>

/**
 * The round running on each state file. Sync turned off and on again starts a new engine while the
 * old one may still be finishing a write.
 */
const rounds = new Map<string, Promise<unknown>>()

/** Resolves once no round is running on a state file; a stopped engine starts no other. */
export async function piSyncRoundsEnded(statePath: string): Promise<void> {
  for (let running = rounds.get(statePath); running; running = rounds.get(statePath)) await running
}

export function createPiSyncEngine(options: PiSyncEngineOptions) {
  const now = options.now ?? (() => new Date())
  const sink = options.log ?? ((code: string) => console.warn(`[pi-sync] ${code}`))
  // The codes this round logged, so a refusal caught per item (a full quota) still shows in status.
  const roundCodes = new Set<string>()
  const log = (code: string) => {
    roundCodes.add(code)
    sink(code)
  }
  const intervalMs = options.intervalMs ?? PI_SYNC_INTERVAL_MS
  let outcome: PiSyncPhase = 'starting'
  // Writes Adea refused for good, kept in the queue until the person has seen them.
  let refused = 0
  let lastSyncedAt: string | undefined
  let state: PiSyncState | undefined
  let savedText: string | undefined
  let client: PiSyncClient | undefined
  let running: Promise<PiSyncResult> | undefined
  let again = false
  let stopped = false
  let interval: ReturnType<typeof setInterval> | undefined
  // The approval this device asked for, kept until it expires so a round never asks twice.
  let approval: PiSyncApproval | undefined
  // Whether the round read or sent anything.
  let moved = false
  // Whether a round is worth starting because this machine has something to send. A round started
  // for that which sent nothing (one item keeps failing) is not repeated until the wait is over.
  let sendsWhatIsDue = true
  let startedForDue = false
  // How long to wait after the last round before asking the server again, and when it ended.
  let waitMs = intervalMs
  let endedAt = Number.NEGATIVE_INFINITY

  function prepare() {
    state ??= readPiSyncState(options.statePath)
    client ??= options.client(state.hlc)
    return { state, client }
  }

  const stateWriter = createPiSyncStateWriter(options.statePath)

  /** Writes the state off the main thread when it differs from what was written last. */
  function save() {
    if (!state) return
    const hlc = client?.clock() ?? state.hlc
    if (hlc) state.hlc = hlc
    const text = serializePiSyncState(state)
    if (text === savedText) return
    savedText = text
    stateWriter.write(text)
  }

  /** Waits until every saved state is on disk. */
  async function stateSaved() {
    try {
      await stateWriter.idle()
    } catch (error) {
      // Not on disk: the next save writes it again.
      savedText = undefined
      throw error
    }
  }

  /** Reads the log on; true when it stopped at a content key not held yet. */
  async function pull(current: PiSyncState, sync: PiSyncClient): Promise<boolean> {
    const pulled = await sync.pull(current.cursor)
    // Before anything is recorded: what is still to send was part of the copy that was deleted.
    if (pulled.erased) throw new Error('SYNC_COPY_DELETED')
    for (const rejected of pulled.rejected) log(rejected.code)
    // The writers record what came back before the cursor moves past it.
    await options.publisher?.observe([...(pulled.base?.heads ?? []), ...pulled.entries])
    options.rewrapper?.observe(pulled.entries, current.cursor, pulled.cursor, pulled.base)
    options.checkpointer?.observe(pulled, current.cursor)
    if (pulled.base) log('SYNC_LOG_COMPACTED_ADOPTED')
    if (pulled.cursor !== current.cursor) moved = true
    current.cursor = pulled.cursor
    save()
    if (pulled.waitingForKey) log('SYNC_WAITING_FOR_KEY')
    return pulled.waitingForKey
  }

  /** Ends a round sync was turned off in, with what it did so far saved. */
  async function stoppedRound(): Promise<PiSyncResult> {
    save()
    await stateSaved()
    return { status: 'stopped' }
  }

  async function round(): Promise<PiSyncResult> {
    roundCodes.clear()
    moved = false
    try {
      await stateSaved()
      const { state: current, client: sync } = prepare()
      // The pull goes first: it shows which content key versions exist, and with part of the log
      // unread this device's keys are behind, so its queue holds rather than send under them.
      if (await pull(current, sync)) return { status: 'waiting_for_key' }
      if (stopped) return await stoppedRound()
      // Writes a past round queued but never saw appended go next, as the same entries, so a lost
      // answer lands once. The view reads them back before anything new is sent.
      if ((await deliverQueued(sync)) && (await pull(current, sync)))
        return { status: 'waiting_for_key' }
      if (stopped) return await stoppedRound()
      const published =
        (await options.publisher?.publish(sync, (code) => roundCodes.add(code))) ?? false
      if (published) moved = true
      if (published && (await pull(current, sync))) return { status: 'waiting_for_key' }
      // After the writers, so this round's own puts are in the view and rewrapped with the rest.
      const rewrapped = (await options.rewrapper?.rewrap(sync)) ?? false
      if (rewrapped) moved = true
      if (rewrapped && (await pull(current, sync))) return { status: 'waiting_for_key' }
      // A write a writer could not deliver (it logged the code and went on) is still queued:
      // the round is not synced until the queue is empty, and this throws why it is not.
      await deliverQueued(sync)
      // The primary's checkpoint, when its gates allow; it never fails the round.
      await options.checkpointer?.write(sync).catch((error: unknown) => log(codeOf(error)))
      save()
      // The cursor is on disk before Adea is told of it.
      await stateSaved()
      await sync.ack?.(current.cursor)
      approval = undefined
      return { status: 'synced' }
    } catch (error) {
      await stateSaved().catch(() => undefined)
      const code = isOffline(error) ? 'SYNC_OFFLINE' : codeOf(error)
      log(code)
      if (code === 'SYNC_COPY_DELETED' && !stopped) {
        stop()
        options.onCopyDeleted?.({ first: lastSyncedAt === undefined })
        return { status: 'stopped', code }
      }
      // The keys this device could read are not current: nothing was sealed or sent under them.
      if (code === 'SYNC_HOLD_FOR_KEYS') return { status: 'waiting_for_key', code }
      if (code === 'SYNC_AUTHOR_UNKNOWN' && (await askForApproval()))
        return { status: 'waiting_for_approval', code }
      return { status: 'failed', code }
    }
  }

  /** Delivers the queue; true when it appended anything. */
  async function deliverQueued(sync: PiSyncClient): Promise<boolean> {
    if (!sync.flush) return false
    try {
      // Writes refused under a key since revoked go out again as new writes once this device
      // signs with an approved key; none is ever resent under the revoked one.
      await sync.replayRevoked?.()
      // A refused write (a revoked key, an oversized entry) is reported and kept, listed for the
      // person, until they have seen it or the same change lands again as a new write.
      const flushed = await sync.flush()
      for (const write of flushed.refused) log(write.code)
      if (flushed.delivered.length > 0) moved = true
      return flushed.delivered.length > 0
    } finally {
      if (sync.pending) refused = syncOutboxCounts(await sync.pending().catch(() => [])).refused
    }
  }

  /** Whether an approval of this device is pending on the manager devices, asking for one if not. */
  async function askForApproval(): Promise<boolean> {
    if (!options.requestApproval) return false
    if (approval && Date.parse(approval.expiresAt) > now().getTime()) return true
    approval = undefined
    const asked = await options.requestApproval().catch(() => 'refused' as const)
    if (typeof asked === 'string') {
      log(asked === 'manager' ? 'SYNC_MANAGER_KEY_UNKNOWN' : 'SYNC_APPROVAL_REFUSED')
      return false
    }
    approval = asked
    return true
  }

  /** What a finished round means for the person. */
  function settle(result: PiSyncResult) {
    if (result.status === 'stopped') outcome = 'stopped'
    else if (result.status === 'waiting_for_key') outcome = 'waiting_for_key'
    else if (result.status === 'waiting_for_approval') outcome = 'waiting_for_approval'
    else if (result.code === 'SYNC_OFFLINE') outcome = 'offline'
    else if (roundCodes.has('SYNC_QUOTA_EXCEEDED')) outcome = 'storage_full'
    else if (result.status === 'failed') outcome = 'failed'
    else {
      outcome = 'synced'
      lastSyncedAt = now().toISOString()
    }
    // A log that moved is likely to move again soon; one that did not is asked less and less often.
    const longest = outcome === 'synced' ? PI_SYNC_IDLE_MAX_MS : PI_SYNC_STUCK_MAX_MS
    waitMs = moved ? intervalMs : Math.max(intervalMs, Math.min(waitMs * 2, longest))
    endedAt = now().getTime()
    sendsWhatIsDue = moved || !startedForDue
    startedForDue = false
  }

  function syncOnce(): Promise<PiSyncResult> {
    if (stopped) return Promise.resolve({ status: 'stopped' })
    // Never two rounds at once: a request during a round runs one more round after it.
    if (running) {
      again = true
      return running
    }
    const before = rounds.get(options.statePath)
    const started = (async () => {
      let result: PiSyncResult
      if (before) {
        // An engine stopped mid-round: how far it read is taken from its state.
        await before
        state = undefined
        client = undefined
      }
      for (;;) {
        again = false
        result = stopped ? { status: 'stopped' } : await round()
        settle(result)
        if (!again || stopped) break
      }
      running = undefined
      return result
    })()
    running = started
    rounds.set(options.statePath, started)
    void started.finally(() => {
      if (rounds.get(options.statePath) === started) rounds.delete(options.statePath)
    })
    return started
  }

  function stop() {
    stopped = true
    if (interval) clearInterval(interval)
    interval = undefined
  }

  let looking = false
  /** Runs a round when the wait is over, or when this machine has something new to send. */
  async function tick() {
    if (stopped || running || looking) return
    // Half an interval of slack: a timer that fires a little early does not wait for the next one.
    if (now().getTime() - endedAt >= waitMs - intervalMs / 2) return void syncOnce()
    // While sync cannot finish, what waits here is not a reason to try sooner.
    if (outcome !== 'synced' || !options.publisher || !sendsWhatIsDue) return
    looking = true
    try {
      if (!(await options.publisher.due()) || stopped || running) return
      startedForDue = true
      void syncOnce()
    } catch (error) {
      log(codeOf(error))
    } finally {
      looking = false
    }
  }

  return {
    start() {
      if (interval || stopped) return
      interval = setInterval(() => void tick(), intervalMs)
      void syncOnce()
    },
    /** The person is back at the app: the waits start short again. */
    wake() {
      if (stopped || !interval) return
      waitMs = intervalMs
      void tick()
    },
    stop,
    syncOnce,
    status(): PiSyncStatus {
      const phase = stopped ? 'stopped' : running ? 'syncing' : outcome
      return {
        state: phase,
        ...(refused > 0 ? { refused } : {}),
        ...(lastSyncedAt ? { lastSyncedAt } : {}),
        ...(phase === 'waiting_for_approval' && approval ? { approval } : {}),
      }
    },
    /** The workspace's stored bytes and quota, when the client can ask. */
    async usage(): Promise<PiSyncUsage | undefined> {
      const { client: sync } = prepare()
      return sync.usage ? sync.usage() : undefined
    },
  }
}

/** A request that never reached Adea: a fetch-level TypeError, or a socket failure Bun names. */
export function isOffline(error: unknown): boolean {
  if (error instanceof DeviceSyncRequestError) return false
  if (error instanceof TypeError && /fetch|network/i.test(error.message)) return true
  const code = (error as { code?: unknown } | null)?.code
  return (
    typeof code === 'string' &&
    /^(?:ConnectionRefused|ConnectionClosed|FailedToOpenSocket|ECONNREFUSED|ECONNRESET|ENOTFOUND|ENETUNREACH|EAI_AGAIN|ETIMEDOUT)$/.test(
      code
    )
  )
}

/** A code for a log line: the sync codes, a file system errno, or a generic failure. */
export function codeOf(error: unknown): string {
  if (
    error instanceof DeviceSyncError ||
    error instanceof DeviceSyncRequestError ||
    error instanceof PiSyncPathError
  )
    return error.code
  const errno = (error as { code?: unknown } | null)?.code
  if (typeof errno === 'string' && /^E[A-Z]+$/.test(errno)) return `SYNC_FS_${errno}`
  // This package's own errors carry a code as their message, never data.
  if (error instanceof Error && /^(?:SYNC|PI)_[A-Z_]+$/.test(error.message)) return error.message
  return 'SYNC_FAILED'
}
