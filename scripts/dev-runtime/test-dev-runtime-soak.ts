// Named M12 soak lane for the Dev Runtime (#426): replays the terminal-channel
// suite for ADEA_DEV_RUNTIME_SOAK_ROUNDS rounds (default 20, the short local
// verification; the 24-hour acceptance soak raises the count) to surface
// descriptor/listener/memory accumulation. Exits nonzero on the first failing
// round, after writing its retained summary artifact.
//
// #538 extends the lane with parameterized durations and a real-Core
// terminal phase:
// - ADEA_DEV_RUNTIME_SOAK_DURATION_MS (0..86400000, default 0) bounds the
//   whole lane by wall clock instead of round count. When set, the unit-suite
//   phase uses at most a quarter of the budget (or its round cap) and the
//   real-Core terminal soak receives the remaining wall clock through
//   ADEA_DEV_RUNTIME_TERMINAL_SOAK_DURATION_MS.
// - scripts/dev-runtime/dev-runtime-terminal-soak.ts drives output floods, resize storms,
//   attach/detach churn, and Core/holder crashes through the pinned Core
//   binary; see that file for its parameters.
//
// #536 adds a chat phase beside the terminal phase:
// scripts/performance/chat-multi-conversation-soak.ts streams several conversations
// through the durable session event log and the transcript pipeline, and
// fails unless memory, disk and descriptors stay flat once the log is at its
// bound. It runs concurrently with the terminal phase for the remaining wall
// clock (ADEA_CHAT_SOAK_DURATION_MS), or its own 20 s default in a rounds-only
// run. A chat budget under ten minutes cannot fill the production bound, so it
// holds the smoke bound (ADEA_CHAT_SOAK_SMALL_BOUNDS=1) unless that is set
// explicitly; the chat summary names which bound it held.
// ADEA_DEV_RUNTIME_SOAK_SKIP_CHAT=1 opts out.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { Effect } from 'effect'

import { writeLaneSummary } from './dev-runtime-lane-report.ts'
import {
  createMetricsHistory,
  HISTORY_WINDOW_MS,
  MAX_POINTS_PER_OWNER,
} from '../../apps/desktop/shell/src/dev-runtime/resources/metrics.ts'
import { hostNative, hostSync, runHostMain } from '../tooling/host-effect.ts'

// Resolved from this file so the soak runs from any working directory.
const CHAT_SOAK_SCRIPT = fileURLToPath(
  new URL('../performance/chat-multi-conversation-soak.ts', import.meta.url)
)

const command = 'bun run test:soak:dev-runtime'

/** What the storage probe established, as the lane summary records it. */
export interface StorageProbe {
  readonly maxPointsPerOwner: number
  readonly samplesFed: number
  readonly storedPointsAtCap: number
  readonly storedPointsAfterExtra: number
  readonly serializedBytesAtCap: number
  readonly serializedBytesAfterExtra: number
  readonly windowMs: number
  readonly probeMs: number
}

/** One failing round of the unit-suite phase. */
export interface RoundFailure {
  readonly round: number
  readonly exitCode: number
}

/** What the chat phase's child process ended with. */
export interface ChatOutcome {
  readonly exitCode: number
  readonly elapsedMs: number
}

/** Metrics history bounds at the named constants: push one owner far past
 * the 720-point cap and across the 24-hour window, measuring the serialized
 * history before/after — storage must not grow once the caps bind. */
function probeMetricsHistoryBound(): StorageProbe {
  const probeStart = performance.now()
  let clock = 1_000_000
  const history = createMetricsHistory({ now: () => clock })
  const owner = {
    ownerId: 'soak-owner',
    processRecordId: 'soak-owner',
    runtimeSessionId: 'soak-session',
  }
  let cpuSeconds = 1
  const record = () => {
    clock += 1_000
    cpuSeconds += 0.5
    history.recordSample(owner, { pid: 1, cpuSeconds, residentBytes: 1024 + (seq % 64) })
  }
  let seq = 0
  const feed = (count: number) => {
    for (let index = 0; index < count; index += 1) {
      seq += 1
      record()
    }
  }
  feed(MAX_POINTS_PER_OWNER + 500)
  const pointsAtCap = history.list()
  if (pointsAtCap.length !== MAX_POINTS_PER_OWNER)
    throw new Error(
      `metrics history exceeded the ${MAX_POINTS_PER_OWNER}-point cap: ${pointsAtCap.length} points`
    )
  const jsonBytesAtCap = JSON.stringify(pointsAtCap).length
  feed(500)
  const pointsAfterExtra = history.list()
  if (pointsAfterExtra.length !== MAX_POINTS_PER_OWNER)
    throw new Error(
      `metrics history grew past the cap after extra samples: ${pointsAfterExtra.length} points`
    )
  const jsonBytesAfterExtra = JSON.stringify(pointsAfterExtra).length
  clock += HISTORY_WINDOW_MS + 1
  feed(1)
  const pointsAtWindow = history.list()
  const horizonIso = new Date(clock - HISTORY_WINDOW_MS).toISOString()
  if (pointsAtWindow.some((point) => point.observedAt < horizonIso))
    throw new Error('metrics history kept points older than the 24-hour window')
  console.log(
    `soak metrics probe passed: 1,721 samples pruned to exactly ${pointsAtCap.length} points ` +
      `(serialized ${jsonBytesAtCap} → ${jsonBytesAfterExtra} bytes after 500 more samples), ` +
      `24h window held after a full-window clock jump`
  )
  return {
    maxPointsPerOwner: MAX_POINTS_PER_OWNER,
    samplesFed: seq,
    storedPointsAtCap: pointsAtCap.length,
    storedPointsAfterExtra: pointsAfterExtra.length,
    serializedBytesAtCap: jsonBytesAtCap,
    serializedBytesAfterExtra: jsonBytesAfterExtra,
    windowMs: HISTORY_WINDOW_MS,
    probeMs: Number((performance.now() - probeStart).toFixed(0)),
  }
}

/** The lane's verdict; `invalid` is a parameter the lane refused before running anything. */
type SoakVerdict = 'passed' | 'failed' | 'invalid'

/** A chat phase child the lane owns: it is stopped if the lane ends before the child does. */
interface ChatChild {
  readonly child: ChildProcess
  readonly outcome: Promise<ChatOutcome>
}

/** Starts the chat phase's child; the scope that acquired it stops it if it is still running. */
const chatChildEffect = (chatEnv: NodeJS.ProcessEnv) =>
  Effect.acquireRelease(
    hostSync((): ChatChild => {
      const chatStart = performance.now()
      const child = spawn('bun', [CHAT_SOAK_SCRIPT], {
        stdio: 'inherit',
        env: chatEnv,
      })
      const outcome = new Promise<ChatOutcome>((resolveExit) => {
        child.on('error', () => resolveExit({ exitCode: 1, elapsedMs: 0 }))
        child.on('exit', (code) =>
          resolveExit({ exitCode: code ?? 1, elapsedMs: Math.round(performance.now() - chatStart) })
        )
      })
      return { child, outcome }
    }),
    ({ child }) =>
      Effect.sync(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
      })
  )

const soakLaneEffect = (environment: NodeJS.ProcessEnv = process.env, startedAt = new Date()) =>
  Effect.scoped(
    Effect.gen(function* () {
      const rounds = Number(environment.ADEA_DEV_RUNTIME_SOAK_ROUNDS ?? 20)
      const durationMs = Number(environment.ADEA_DEV_RUNTIME_SOAK_DURATION_MS ?? 0)
      if (!Number.isInteger(rounds) || rounds < 1 || rounds > 1000) {
        console.error('ADEA_DEV_RUNTIME_SOAK_ROUNDS must be an integer from 1 to 1000')
        return 'invalid' satisfies SoakVerdict
      }
      if (!Number.isFinite(durationMs) || durationMs < 0 || durationMs > 86_400_000) {
        console.error('ADEA_DEV_RUNTIME_SOAK_DURATION_MS must be a number from 0 to 86400000')
        return 'invalid' satisfies SoakVerdict
      }

      const laneStarted = performance.now()
      const { storage, probeFailure } = yield* Effect.try({
        try: probeMetricsHistoryBound,
        catch: (error) => (error instanceof Error ? error.message : String(error)),
      }).pipe(
        Effect.match({
          onSuccess: (metrics) => ({
            storage: { metrics } as Record<string, unknown>,
            probeFailure: null,
          }),
          onFailure: (message) => {
            console.error(`soak storage probe failed: ${message}`)
            return { storage: {} as Record<string, unknown>, probeFailure: message }
          },
        })
      )

      const roundDurationsMs: number[] = []
      let failure: RoundFailure | null = probeFailure ? { round: 0, exitCode: 1 } : null
      for (let round = 1; round <= rounds; round += 1) {
        const roundStart = performance.now()
        const result = yield* hostSync(() =>
          spawnSync(
            'bun',
            ['test', '--timeout', '120000', 'apps/desktop/tests/terminal-channel.test.ts'],
            {
              stdio: 'inherit',
            }
          )
        )
        roundDurationsMs.push(Math.round(performance.now() - roundStart))
        if (result.status !== 0) {
          console.error(`Dev Runtime soak failed on round ${round}/${rounds}`)
          failure = { round, exitCode: result.status ?? 1 }
          break
        }
        if (durationMs > 0 && performance.now() - laneStarted >= durationMs / 4) {
          break
        }
      }

      // Chat phase (#536), started first so it runs beside the terminal phase.
      const CHAT_SMOKE_BELOW_MS = 600_000
      let chatPhase: ChatChild | null = null
      if (failure === null && environment.ADEA_DEV_RUNTIME_SOAK_SKIP_CHAT !== '1') {
        const chatEnv: NodeJS.ProcessEnv = { ...environment }
        if (durationMs > 0 && chatEnv.ADEA_CHAT_SOAK_DURATION_MS === undefined) {
          const remaining = Math.round(durationMs - (performance.now() - laneStarted))
          chatEnv.ADEA_CHAT_SOAK_DURATION_MS = String(Math.max(1_000, remaining))
        }
        const chatBudgetMs = Number(chatEnv.ADEA_CHAT_SOAK_DURATION_MS ?? 20_000)
        if (chatEnv.ADEA_CHAT_SOAK_SMALL_BOUNDS === undefined && chatBudgetMs < CHAT_SMOKE_BELOW_MS)
          chatEnv.ADEA_CHAT_SOAK_SMALL_BOUNDS = '1'
        chatPhase = yield* chatChildEffect(chatEnv)
      }

      // Real-Core terminal soak phase (#538). ADEA_DEV_RUNTIME_SOAK_SKIP_TERMINAL=1
      // opts out for a unit-rounds-only run; the named lane still reports the skip.
      let terminalExitCode = 0
      let terminalSkipped = false
      if (failure === null && environment.ADEA_DEV_RUNTIME_SOAK_SKIP_TERMINAL !== '1') {
        const phaseEnv: NodeJS.ProcessEnv = { ...environment }
        if (durationMs > 0 && phaseEnv.ADEA_DEV_RUNTIME_TERMINAL_SOAK_DURATION_MS === undefined) {
          const remaining = Math.max(0, Math.round(durationMs - (performance.now() - laneStarted)))
          phaseEnv.ADEA_DEV_RUNTIME_TERMINAL_SOAK_DURATION_MS = String(remaining)
        }
        const terminalStart = performance.now()
        const terminal = yield* hostSync(() =>
          spawnSync('bun', ['scripts/dev-runtime/dev-runtime-terminal-soak.ts'], {
            stdio: 'inherit',
            env: phaseEnv,
          })
        )
        const terminalElapsedMs = Math.round(performance.now() - terminalStart)
        terminalExitCode = terminal.status ?? 1
        yield* hostNative(() =>
          writeLaneSummary('soak-terminal-phase', {
            command: 'bun scripts/dev-runtime/dev-runtime-terminal-soak.ts',
            status: terminalExitCode === 0 ? 'passed' : 'failed',
            startedAt: new Date(),
            details: {
              elapsedMs: terminalElapsedMs,
              exitCode: terminalExitCode,
              summaryArtifact: 'artifacts/dev-runtime/terminal-soak-summary.json',
            },
          })
        )
      } else {
        terminalSkipped = true
      }

      const running = chatPhase
      const chat = running ? yield* Effect.promise(() => running.outcome) : null
      const chatExitCode = chat?.exitCode ?? 0

      const elapsedMs = Math.round(performance.now() - laneStarted)
      const laneStatus: SoakVerdict =
        failure || terminalExitCode !== 0 || chatExitCode !== 0 ? 'failed' : 'passed'
      yield* hostNative(() =>
        writeLaneSummary('soak', {
          command,
          status: laneStatus,
          startedAt,
          details: {
            rounds: failure ? failure.round : roundDurationsMs.length,
            requestedRounds: rounds,
            durationBudgetMs: durationMs,
            elapsedMs,
            exitCode: failure ? failure.exitCode : terminalExitCode || chatExitCode,
            roundDurationsMs,
            storage,
            ...(probeFailure ? { storageProbeError: probeFailure } : {}),
            terminalPhase: terminalSkipped
              ? 'skipped (ADEA_DEV_RUNTIME_SOAK_SKIP_TERMINAL=1)'
              : 'ran; see artifacts/dev-runtime/terminal-soak-summary.json',
            chatPhase: chat
              ? {
                  exitCode: chat.exitCode,
                  elapsedMs: chat.elapsedMs,
                  summaryArtifact: 'artifacts/dev-runtime/chat-soak-summary.json',
                }
              : environment.ADEA_DEV_RUNTIME_SOAK_SKIP_CHAT === '1'
                ? 'skipped (ADEA_DEV_RUNTIME_SOAK_SKIP_CHAT=1)'
                : 'not run (an earlier phase failed)',
          },
        })
      )
      return laneStatus
    })
  )

if (import.meta.main) {
  let laneStatus = 'failed' as SoakVerdict
  await runHostMain(
    soakLaneEffect().pipe(
      Effect.map((verdict) => {
        laneStatus = verdict
      })
    )
  )
  // An interrupted lane keeps the signal's exit code (130 or 143).
  if (process.exitCode === undefined) {
    if (laneStatus === 'invalid') process.exit(2)
    // The lane's exit code is its verdict: a failed phase must fail the command, not only its summary.
    if (laneStatus !== 'passed') process.exit(1)
  }
}
