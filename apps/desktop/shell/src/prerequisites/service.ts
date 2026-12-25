// The per-machine prerequisite service behind `dev.prerequisites.*` (adea#330). It runs on the
// machine that executes sessions, so every check and install happens there; a controller reaches
// another machine through the peer route, keyed by that machine's id.
//
// - Detection is cached for a short while; `refresh` (Recheck) probes again.
// - Installs run only on an explicit, approved request. Each prerequisite has its own job, so jobs
//   run in parallel and one failing never stops another. A job reports progress, can be cancelled
//   and can be retried; a finished job always probes again, so the state comes from detection and
//   never from the installer's say-so.
// - Not now (defer) is remembered per machine and never makes a mode ready.
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import {
  prerequisiteIds,
  prerequisiteModeReport,
  prerequisiteModes,
  type HostPrerequisiteReport,
  type PrerequisiteId,
  type PrerequisiteJob,
  type PrerequisiteOutcome,
  type PrerequisiteStatus,
} from '../../../../../packages/types/src/dev-runtime-prerequisites'
import { writeFileAtomicSync } from '../atomic-file'
import { readJsonStateForUpdate } from '../json-state-file'
import { osVersionLabel, reportPlatform, type HostFacts } from './host'
import {
  PrerequisiteInstallError,
  type InstallResult,
  type PrerequisiteProvider,
  type ProbeResult,
} from './provider'

export class PrerequisiteServiceError extends Error {
  constructor(
    readonly code: 'capability_unavailable' | 'invalid_state' | 'not_found',
    message: string
  ) {
    super(message)
    this.name = 'PrerequisiteServiceError'
  }
}

export type DeferralStore = Readonly<{
  read(): ReadonlySet<PrerequisiteId>
  write(deferred: ReadonlySet<PrerequisiteId>): void
}>

/** `<data>/desktop-state/prerequisites.json`: the prerequisites the person deferred here. */
export function fileDeferralStore(dataDir: string): DeferralStore {
  const path = join(dataDir, 'desktop-state', 'prerequisites.json')
  return {
    read() {
      try {
        const raw = JSON.parse(readFileSync(path, 'utf8')) as { deferred?: unknown }
        const ids = Array.isArray(raw.deferred) ? raw.deferred : []
        return new Set(
          ids.filter((id): id is PrerequisiteId =>
            (prerequisiteIds as readonly unknown[]).includes(id)
          )
        )
      } catch {
        return new Set()
      }
    },
    write(deferred) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      // Refused while the saved list cannot be read; a damaged one is kept aside.
      readJsonStateForUpdate(path)
      writeFileAtomicSync(path, `${JSON.stringify({ deferred: [...deferred].toSorted() })}\n`)
    },
  }
}

export type PrerequisiteServiceInput = Readonly<{
  facts: HostFacts
  providers: readonly PrerequisiteProvider[]
  deferrals: DeferralStore
  now?: () => number
  /** How long a probe is reused without Recheck. */
  probeTtlMs?: number
}>

export type PrerequisiteService = Readonly<{
  status(options?: Readonly<{ refresh?: boolean }>): Promise<HostPrerequisiteReport>
  /** Starts the approved install and answers at once; `status` follows it. */
  install(id: PrerequisiteId): Promise<HostPrerequisiteReport>
  cancel(id: PrerequisiteId): Promise<HostPrerequisiteReport>
  defer(id: PrerequisiteId, deferred: boolean): Promise<HostPrerequisiteReport>
  /** Every job in flight, for a caller that waits (tests). */
  settled(): Promise<void>
}>

type Job = {
  abort: AbortController
  view: Extract<PrerequisiteJob, { state: 'running' }>
  done: Promise<void>
}

type Entry = {
  probe?: ProbeResult
  probedAt: number
  probing?: Promise<ProbeResult>
  job?: Job
  outcome?: PrerequisiteOutcome
  /** The installer handed over to an OS dialog the person has to finish. */
  handedOff: boolean
  /** The last failed install ran out of time. */
  timedOut: boolean
}

const MESSAGE_MAX = 2048

function probeFailure(): ProbeResult {
  return {
    state: 'failed',
    reason: 'probe_failed',
    message: 'ADEA could not check this on the machine.',
    install: { available: false },
  }
}

/** What a probe says, as the status fields it decides. */
function said(state: ProbeResult) {
  return {
    state: state.state,
    ...(state.reason ? { reason: state.reason } : {}),
    ...(state.message ? { message: state.message.slice(0, MESSAGE_MAX) } : {}),
  }
}

export function createPrerequisiteService(input: PrerequisiteServiceInput): PrerequisiteService {
  const now = input.now ?? Date.now
  const ttl = input.probeTtlMs ?? 30_000
  const providers = new Map(input.providers.map((provider) => [provider.id, provider]))
  const entries = new Map<PrerequisiteId, Entry>(
    input.providers.map((provider) => [
      provider.id,
      { probedAt: 0, handedOff: false, timedOut: false },
    ])
  )
  const iso = () => new Date(now()).toISOString()

  function providerFor(
    id: PrerequisiteId
  ): Readonly<{ provider: PrerequisiteProvider; entry: Entry }> {
    const provider = providers.get(id)
    const entry = entries.get(id)
    if (!provider || !entry)
      throw new PrerequisiteServiceError('not_found', `${id} is not checked on this machine`)
    return { provider, entry }
  }

  async function probe(id: PrerequisiteId, refresh: boolean): Promise<ProbeResult> {
    const { provider, entry } = providerFor(id)
    if (!refresh && entry.probe && now() - entry.probedAt < ttl) return entry.probe
    entry.probing ??= provider
      .probe(refresh)
      .catch(probeFailure)
      .then((result) => {
        entry.probe = result
        entry.probedAt = now()
        if (result.state === 'ready') entry.handedOff = false
        return result
      })
      .finally(() => {
        entry.probing = undefined
      })
    return entry.probing
  }

  function compose(id: PrerequisiteId, deferred: ReadonlySet<PrerequisiteId>): PrerequisiteStatus {
    const { provider, entry } = providerFor(id)
    const found = entry.probe ?? probeFailure()
    const base = {
      id,
      ...(found.version ? { version: found.version } : {}),
      ...(provider.minimumVersion ? { minimumVersion: provider.minimumVersion } : {}),
      install: found.install,
      job: entry.job ? entry.job.view : ({ state: 'idle' } as const),
      deferred: deferred.has(id),
      ...(entry.outcome ? { lastOutcome: entry.outcome } : {}),
    }
    // Detection decides `ready`; nothing else does.
    if (found.state === 'ready' || entry.job) return { ...base, ...said(found) }
    if (entry.handedOff && found.state === 'missing')
      return {
        ...base,
        state: 'action_required',
        reason: 'finish_install',
        message: 'Finish the install on this machine, then check again.',
      }
    if (entry.outcome?.result === 'failed' && found.state === 'missing')
      return {
        ...base,
        state: 'failed',
        reason: entry.timedOut ? 'install_timeout' : 'install_failed',
        message: entry.outcome.message ?? 'The install failed.',
      }
    return { ...base, ...said(found) }
  }

  async function report(refresh: boolean): Promise<HostPrerequisiteReport> {
    await Promise.all(
      [...entries.keys()].map((id) =>
        // A running job keeps its last probe; the job's own end probes again.
        entries.get(id)?.job ? undefined : probe(id, refresh)
      )
    )
    // A Not now is answered once the prerequisite is ready: it is dropped from the store, so it
    // never outlives the thing it deferred (#344, #348 Q17).
    const stored = input.deferrals.read()
    const answered = [...stored].filter((id) => entries.get(id)?.probe?.state === 'ready')
    const deferred = answered.length
      ? new Set([...stored].filter((id) => !answered.includes(id)))
      : stored
    if (answered.length) input.deferrals.write(deferred)
    const prerequisites = [...entries.keys()].map((id) => compose(id, deferred))
    const osVersion = osVersionLabel(input.facts)
    return {
      host: {
        platform: reportPlatform(input.facts.platform),
        arch: input.facts.arch.slice(0, 32) || 'unknown',
        ...(osVersion ? { osVersion: osVersion.slice(0, 64) } : {}),
      },
      observedAt: iso(),
      prerequisites,
      modes: prerequisiteModes.map((mode) => prerequisiteModeReport(mode, prerequisites)),
    }
  }

  function setDeferred(id: PrerequisiteId, deferred: boolean): void {
    const current = new Set(input.deferrals.read())
    if (deferred === current.has(id)) return
    if (deferred) current.add(id)
    else current.delete(id)
    input.deferrals.write(current)
  }

  function start(id: PrerequisiteId): void {
    const { provider, entry } = providerFor(id)
    const abort = new AbortController()
    const job: Job = {
      abort,
      view: { state: 'running', phase: 'preparing', startedAt: iso() },
      done: Promise.resolve(),
    }
    entry.job = job
    entry.outcome = undefined
    entry.handedOff = false
    entry.timedOut = false
    job.done = Promise.resolve()
      .then(() =>
        provider.install({
          signal: abort.signal,
          progress: (update) => {
            if (entry.job !== job) return
            const percent =
              update.percent === undefined
                ? job.view.percent
                : Math.round(Math.max(0, Math.min(100, update.percent)))
            job.view = {
              state: 'running',
              phase: update.phase,
              startedAt: job.view.startedAt,
              ...(percent !== undefined ? { percent } : {}),
              ...(update.line ? { line: update.line.slice(0, 512) } : {}),
            }
          },
        })
      )
      .then(async (result: InstallResult) => {
        if (abort.signal.aborted) throw new PrerequisiteInstallError('cancelled', 'cancelled')
        const after = await probe(id, true)
        if (after.state === 'ready' || after.state === 'action_required')
          entry.outcome = { result: 'succeeded', at: iso() }
        else if (result === 'handed_off') {
          entry.handedOff = true
          entry.outcome = { result: 'succeeded', at: iso() }
        } else
          entry.outcome = {
            result: 'failed',
            at: iso(),
            message: 'The install finished, but ADEA could not find it on this machine.',
          }
      })
      .catch(async (error: unknown) => {
        const cancelled =
          abort.signal.aborted ||
          (error instanceof PrerequisiteInstallError && error.code === 'cancelled')
        entry.timedOut =
          error instanceof PrerequisiteInstallError && error.code === 'install_timeout'
        entry.outcome = cancelled
          ? { result: 'cancelled', at: iso() }
          : {
              result: 'failed',
              at: iso(),
              message: (error instanceof Error && error.message
                ? error.message
                : 'The install failed.'
              ).slice(0, MESSAGE_MAX),
            }
        await probe(id, true)
      })
      .finally(() => {
        if (entry.job === job) entry.job = undefined
      })
  }

  return {
    status: (options) => report(options?.refresh === true),
    async install(id) {
      const { entry } = providerFor(id)
      if (!entry.job) {
        const found = await probe(id, true)
        if (found.state === 'ready') return report(false)
        if (!found.install.available)
          throw new PrerequisiteServiceError(
            'capability_unavailable',
            found.state === 'unsupported'
              ? (found.message ?? 'This machine cannot run it.')
              : 'ADEA cannot install this here. Follow the shown steps instead.'
          )
        // Installing answers an earlier Not now.
        setDeferred(id, false)
        // Another install may have started while this one looked: one job, never two installers.
        if (!entry.job) start(id)
      }
      return report(false)
    },
    async cancel(id) {
      const { entry } = providerFor(id)
      entry.job?.abort.abort()
      return report(false)
    },
    async defer(id, deferred) {
      providerFor(id)
      setDeferred(id, deferred)
      return report(false)
    },
    async settled() {
      await Promise.all([...entries.values()].map((entry) => entry.job?.done))
    },
  }
}
