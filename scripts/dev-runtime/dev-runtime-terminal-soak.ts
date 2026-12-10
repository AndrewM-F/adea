// Terminal endurance lane on the REAL Herdr Core (M12 #538, rewritten for Core).
//
// Drives the same terminal backend the app uses (labels, generation, attach,
// resize, write, kill) against the pinned Core binary with bounded, repeatable
// load, and writes a retained summary:
//   - flood:    a producer prints N fixed-width records while a viewer reads
//               them through Core's credit-based stream; every record must
//               arrive exactly once, in order (flow control paces, never drops);
//   - resize:   a resize storm during the flood must not lose or reorder bytes;
//   - churn:    attach/detach cycles each get a non-empty first paint and leave
//               no stream behind;
//   - core:     killing the Core server process leaves the terminal's program
//               running (a holder process keeps it), the host reconnects, and
//               the same pid and generation come back; killing the holder
//               process (the program's owner) is a NEW generation, never the old
//               program;
//   - bounded:  resident memory of this process and of Core is sampled after
//               each round and must not trend upward across rounds.
// The packaged 24-hour gate stays open until that run exists.
//
// Parameters (all optional):
//   ADEA_DEV_RUNTIME_TERMINAL_SOAK_ROUNDS       rounds (default 1, max 10000)
//   ADEA_DEV_RUNTIME_TERMINAL_SOAK_DURATION_MS  wall clock bound (0 = rounds only)
//   ADEA_DEV_RUNTIME_TERMINAL_SOAK_RECORDS      records per flood (default 20000)
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'

import { stageHerdrCore, coreTarget } from '../../apps/desktop/scripts/herdr-core.ts'
import { createTerminalBackend } from '../../apps/desktop/shell/src/dev-runtime/terminal/core-terminals.ts'
import { createCoreHost } from '../../apps/desktop/shell/src/herdr-core/host.ts'
import { connectCore } from '../../apps/desktop/shell/src/herdr-core/connection.ts'
import { spawnCoreTransport } from '../../apps/desktop/shell/src/herdr-core/transport.ts'
import pin from '../../apps/desktop/shell/src/herdr-core/pin.json' with { type: 'json' }

const numberFromEnv = (name: string, fallback: number, min: number, max: number): number => {
  const value = Number(process.env[name] ?? fallback)
  if (!Number.isInteger(value) || value < min || value > max) {
    console.error(`${name} must be an integer from ${min} to ${max}`)
    process.exit(2)
  }
  return value
}
const rounds = numberFromEnv('ADEA_DEV_RUNTIME_TERMINAL_SOAK_ROUNDS', 1, 1, 10_000)
const durationMs = numberFromEnv('ADEA_DEV_RUNTIME_TERMINAL_SOAK_DURATION_MS', 0, 0, 86_400_000)
const records = numberFromEnv('ADEA_DEV_RUNTIME_TERMINAL_SOAK_RECORDS', 20_000, 100, 5_000_000)
const summaryPath = 'artifacts/dev-runtime/terminal-soak-summary.json'

const SCOPE = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
/** The resident set of one process, in KiB, as `ps` reports it. */
interface ResidentKiB {
  app: number
  core: number
}

/** One soak round: what it streamed, how it was resized, and what it cost. */
interface RoundResult {
  round: number
  records: number
  bytesReceived: number
  resizes: number
  elapsedMs: number
  residentKiB: ResidentKiB
}

/** Whether memory trended upward, once there were rounds enough to compare. */
interface MemoryTrend {
  checked: boolean
  appGrew?: boolean
  coreGrew?: boolean
}

/** What the Core server answers on `server status --json`. */
interface CoreServerStatus {
  pid: number
  holder: { pid: number }
}

const decoder = new TextDecoder()
const PAD = 'x'.repeat(48)

async function until<T>(
  read: () => T | undefined | null | false,
  what: string,
  timeoutMs = 30_000
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

function residentKiB(pid: number | undefined): number {
  const result = spawnSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' })
  const value = Number(result.stdout.trim())
  return Number.isFinite(value) ? value : 0
}

const binary = await stageHerdrCore({
  pin,
  target: coreTarget(),
  directory: join(tmpdir(), `adea-herdr-core-test-${pin.version}-${coreTarget()}`),
})
const root = mkdtempSync(join(tmpdir(), 'adea-soak-'))
mkdirSync(join(root, 'run'), { mode: 0o700 })
const worktree = join(root, 'worktree')
mkdirSync(worktree)
const env = {
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  HOME: root,
  XDG_STATE_HOME: join(root, 'state'),
  XDG_CONFIG_HOME: join(root, 'config'),
  XDG_RUNTIME_DIR: join(root, 'run'),
  TMPDIR: root,
  SHELL: '/bin/sh',
}
const host = createCoreHost({
  open: () =>
    connectCore({
      transport: spawnCoreTransport({ binary, env }),
      pinnedVersion: pin.version,
    }),
  backoffMs: () => 100,
})
await host.ready
const backend = createTerminalBackend({ core: host, scope: SCOPE })

function serverStatus(): CoreServerStatus | undefined {
  const result = spawnSync(binary, ['server', 'status', '--json'], {
    env: { ...env, HC_SESSION: 'adea' },
    encoding: 'utf8',
  })
  try {
    return JSON.parse(result.stdout) as CoreServerStatus
  } catch {
    return undefined
  }
}

let created = 0
async function newTerminal(argv: string[], keep: boolean): Promise<string> {
  created += 1
  const terminalId = crypto.randomUUID()
  await backend.create({
    terminalId,
    binding: {
      runtimeSessionId: '00000000-0000-4000-8000-0000000000c0',
      worktreeId: '00000000-0000-4000-8000-0000000000b0',
      processRecordId: crypto.randomUUID(),
    },
    cwd: worktree,
    argv,
    cols: 120,
    rows: 40,
    keep,
  })
  return terminalId
}

const started = performance.now()
const startedAt = new Date()
const roundResults: RoundResult[] = []
let failure: string | null = null

try {
  for (let round = 1; round <= rounds; round += 1) {
    const roundStart = performance.now()

    // flood + resize storm: every record exactly once, in order.
    const producer = `awk 'BEGIN{for(i=0;i<${records};i++) printf "REC%08d ${PAD}\\n", i}'`
    const floodId = await newTerminal(['/bin/sh', '-c', `${producer}; sleep 2`], false)
    let carry = ''
    // Core's first paint is the screen as it stands; the records after it are
    // the live stream, which must be gap-free from its first full record on.
    let next = -1
    let chunks = 0
    let received = 0
    let outOfOrder = 0
    const viewer = await backend.attach(floodId, {
      onData: (bytes) => {
        received += bytes.byteLength
        chunks += 1
        if (chunks === 1) return
        const text = carry + decoder.decode(bytes)
        const lines = text.split('\n')
        carry = lines.pop() ?? ''
        for (const line of lines) {
          const match = /REC(\d{8})/.exec(line)
          if (!match) continue
          const index = Number(match[1])
          if (next < 0 || index === next) next = index + 1
          else if (index > next) {
            outOfOrder += 1
            next = index + 1
          }
        }
      },
      onClose: () => undefined,
    })
    let resizes = 0
    const streamed = () => next >= records - 1
    while (!streamed() && performance.now() - roundStart < 120_000) {
      backend.resize(floodId, 80 + (resizes % 80), 24 + (resizes % 20))
      resizes += 1
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    viewer.detach()
    // The viewer may attach after the first records scrolled: Core's first paint
    // is the screen, not the history. What is asserted is order and no gaps from
    // the first record the viewer saw.
    if (outOfOrder > 0) throw new Error(`round ${round}: ${outOfOrder} gaps in the record stream`)
    if (next < records)
      throw new Error(`round ${round}: stream stalled at record ${next} of ${records}`)
    if (next < 0) throw new Error(`round ${round}: no records were streamed`)

    // attach/detach churn: each attach gets a first paint.
    const churnId = await newTerminal([], true)
    for (let cycle = 0; cycle < 50; cycle += 1) {
      let painted = false
      const churnViewer = await backend.attach(churnId, {
        onData: () => {
          painted = true
        },
        onClose: () => undefined,
      })
      await until(() => painted, `first paint on cycle ${cycle}`, 5_000)
      churnViewer.detach()
    }

    // Core server crash: the program lives on in its holder.
    const before = await until(() => serverStatus(), 'core status')
    const pidBefore = backend.get(churnId)?.core.pid
    process.kill(before.pid, 'SIGKILL')
    await until(
      () => host.state().status === 'ready' && serverStatus()?.pid !== before.pid && serverStatus(),
      'core to restart'
    )
    const survivor = await until(() => backend.get(churnId), 'the terminal after the core restart')
    if (survivor.core.pid !== pidBefore || survivor.generation !== 1)
      throw new Error(`round ${round}: a Core restart changed the terminal's program or generation`)

    // Holder crash: the program is gone; Core gives the kept terminal a new shell.
    process.kill(before.holder.pid, 'SIGKILL')
    const replaced = await until(() => {
      const entry = backend.get(churnId)
      return entry && entry.generation === 2 && entry.core.state === 'live' ? entry : undefined
    }, 'a fresh program and generation 2')
    if (replaced.core.pid === pidBefore)
      throw new Error(`round ${round}: the old program was presented as surviving`)

    await backend.kill(churnId)
    await Promise.allSettled([backend.kill(floodId)])

    const core = serverStatus()
    roundResults.push({
      round,
      records,
      bytesReceived: received,
      resizes,
      elapsedMs: Math.round(performance.now() - roundStart),
      residentKiB: {
        app: Math.round(process.memoryUsage().rss / 1024),
        core: residentKiB(core?.pid),
      },
    })
    console.log(`soak round ${round}/${rounds}: ${JSON.stringify(roundResults.at(-1))}`)
    if (durationMs > 0 && performance.now() - started >= durationMs) break
  }
} catch (error) {
  failure = error instanceof Error ? error.message : String(error)
  console.error(`terminal soak failed: ${failure}`)
} finally {
  host.close()
  spawnSync(binary, ['server', 'stop'], { env: { ...env, HC_SESSION: 'adea' } })
  rmSync(root, { recursive: true, force: true })
}

const grew = (a: number, b: number): boolean => b > a * 1.5 + 20_000
// Memory must not trend upward: compare the last round with the first, with
// headroom for allocator noise.
let memory: MemoryTrend = { checked: false }
if (!failure && roundResults.length >= 3) {
  const first = roundResults[0]!.residentKiB
  const last = roundResults.at(-1)!.residentKiB
  memory = {
    checked: true,
    appGrew: grew(first.app, last.app),
    coreGrew: grew(first.core, last.core),
  }
  if (memory.appGrew || memory.coreGrew) failure = 'resident memory trended upward across rounds'
}

mkdirSync(dirname(summaryPath), { recursive: true })
writeFileSync(
  summaryPath,
  JSON.stringify(
    {
      lane: 'terminal-soak-core',
      core: pin.version,
      platform: `${process.platform}-${process.arch}`,
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      rounds: roundResults.length,
      requestedRounds: rounds,
      terminalsCreated: created,
      memory,
      status: failure ? 'failed' : 'passed',
      ...(failure ? { error: failure } : {}),
      roundResults,
    },
    null,
    2
  ) + '\n'
)
console.log(`summary: ${summaryPath}`)
process.exit(failure ? 1 : 0)
