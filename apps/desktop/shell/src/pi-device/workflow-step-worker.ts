// This machine's step worker for user-authored workflows (adea#400). The Pi host's Control Plane
// queues each agent step of a run until a worker claims it under a lease
// (`user-workflow.step.claim`). This worker, once the person picks a checkout for it in Settings ›
// Machines › Octy › Workflows, claims one step at a time and runs it as an ordinary Dev session in
// that checkout: `dev.session.create`, then `dev.session.launchDefault` with the step's prompt,
// through the Dev Runtime's in-process lane in this machine's own scope, exactly as the window
// starts a session. The session stays in Dev for the person to read and continue.
//
// The step is done when the agent finishes its turn (the run waits for input) or the run ends; a
// run that fails, is cancelled or loses its harness fails the step. The report carries the outcome,
// a fixed sentence and the session's id as its output reference, never the agent's words or files.
// A run still working when the lease is about to lapse is reported failed (STEP_TIMED_OUT), so the
// Control Plane can retry it within the step's maxAttempts; the session itself is left running.
import { readFileSync } from 'node:fs'
import { randomBytes, randomUUID } from 'node:crypto'
import { basename } from 'node:path'

import {
  devOperationDefinitions,
  type DevCommand,
  type DevOperation,
  type DevReply,
  type DevResourceBinding,
  type Scope,
} from '../../../../../packages/types/src/dev-runtime'
import { DEVICE_LEAD_PROFILE_PIN } from '../../../../../packages/types/src/device-lead-profile'
import { writeFileDurably } from '../durable-file'
import { isRecord, type PiDeviceLocalHost } from './local-credentials'
import {
  UserWorkflowRefusal,
  type UserWorkflowStepLane,
  type UserWorkflowStepReport,
  type UserWorkflowWorkerControl,
} from './local-workflows'

const RUN_ID = /^uwr_[0-9A-HJKMNP-TV-Z]{26}$/
const STEP_ID = /^[a-z][a-z0-9-]{0,63}$/
/** How often an idle worker asks for a step. */
const CLAIM_EVERY_MS = 15_000
/** How often a running step's harness run is read. */
const WATCH_EVERY_MS = 5_000
/** A step is reported this long before its lease lapses, so the report still counts. */
const LEASE_MARGIN_MS = 60_000
/**
 * Waiting for input before the agent was ever seen working counts as done only after this long: a
 * harness may wait for input for a moment before the first prompt lands.
 */
const FIRST_TURN_GRACE_MS = 2 * 60_000
const CHECKOUT_LIST_LIMIT = 200

type Settings = Readonly<{ v: 1; workspaces: Readonly<Record<string, { worktreeId: string }>> }>

type Claim = Readonly<{
  runId: string
  stepId: string
  title: string
  prompt: string
  attempt: number
  leaseExpiresAt: number
}>

export type WorkflowStepActivity = Readonly<{
  runId: string
  stepId: string
  title: string
  startedAt: string
  runtimeSessionId?: string
}>

export type WorkflowStepOutcome = Readonly<{
  runId: string
  stepId: string
  title: string
  outcome: 'succeeded' | 'failed'
  failureCode?: string
  at: string
}>

export type WorkflowStepWorkerDev = Readonly<{
  /** This window's scope; the worker runs only while it is the host's workspace. */
  scope(): Scope | undefined
  /** The Dev Runtime's in-process lane. */
  dispatch(command: DevCommand): Promise<DevReply>
}>

class StepFailure extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

function decodeSettings(value: unknown): Settings {
  if (!isRecord(value) || value.v !== 1 || !isRecord(value.workspaces))
    return { v: 1, workspaces: {} }
  const workspaces: Record<string, { worktreeId: string }> = {}
  for (const [workspaceId, entry] of Object.entries(value.workspaces))
    if (isRecord(entry) && typeof entry.worktreeId === 'string' && entry.worktreeId.length > 0)
      workspaces[workspaceId] = { worktreeId: entry.worktreeId }
  return { v: 1, workspaces }
}

/** The worker's choices kept in one owner-only file. */
export function workflowStepWorkerFile(path: string) {
  return {
    load(): unknown {
      try {
        return JSON.parse(readFileSync(path, 'utf8'))
      } catch {
        return undefined
      }
    },
    save(value: unknown) {
      writeFileDurably(path, `${JSON.stringify(value)}\n`, { mode: 0o600 })
    },
  }
}

function decodeClaim(value: Record<string, unknown>): Claim | undefined {
  const lease = typeof value.leaseExpiresAt === 'string' ? Date.parse(value.leaseExpiresAt) : NaN
  if (
    typeof value.runId !== 'string' ||
    !RUN_ID.test(value.runId) ||
    typeof value.stepId !== 'string' ||
    !STEP_ID.test(value.stepId) ||
    typeof value.title !== 'string' ||
    typeof value.prompt !== 'string' ||
    value.prompt.length === 0 ||
    typeof value.attempt !== 'number' ||
    !Number.isInteger(value.attempt) ||
    value.attempt < 1 ||
    !Number.isFinite(lease)
  )
    return undefined
  return {
    runId: value.runId,
    stepId: value.stepId,
    title: value.title,
    prompt: value.prompt,
    attempt: value.attempt,
    leaseExpiresAt: lease,
  }
}

/** What a person calls a checkout: its title, else its folder, else its branch. */
function checkoutLabel(item: Record<string, unknown>): string {
  if (typeof item.title === 'string' && item.title.trim()) return item.title.trim()
  if (typeof item.canonicalRoot === 'string' && item.canonicalRoot)
    return basename(item.canonicalRoot)
  if (typeof item.branchRef === 'string' && item.branchRef)
    return item.branchRef.replace(/^refs\/heads\//, '')
  return 'Checkout'
}

export function createWorkflowStepWorker(options: {
  lane: UserWorkflowStepLane
  dev: WorkflowStepWorkerDev
  host: () => PiDeviceLocalHost | undefined
  /** Where the chosen checkout per workspace is kept (`workflowStepWorkerFile`). */
  settings: Readonly<{ load(): unknown; save(value: unknown): void }>
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  claimEveryMs?: number
  watchEveryMs?: number
}) {
  const now = () => options.now?.() ?? Date.now()
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const watchEvery = options.watchEveryMs ?? WATCH_EVERY_MS
  let settings = decodeSettings(options.settings.load())
  let current: WorkflowStepActivity | undefined
  let last: WorkflowStepOutcome | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let stopped = false
  const isStopped = () => stopped

  const command = (
    scope: Scope,
    operation: DevOperation,
    body: Record<string, unknown>,
    extra: Readonly<{ resource?: DevResourceBinding; idempotencyKey?: string }> = {}
  ): DevCommand => {
    const issued = new Date(now())
    return {
      schemaVersion: 1,
      operation,
      requestId: randomUUID(),
      nonce: randomBytes(16).toString('base64url'),
      issuedAt: issued.toISOString(),
      expiresAt: new Date(issued.getTime() + 30_000).toISOString(),
      scope,
      capabilities: [...devOperationDefinitions[operation].capabilities],
      ...(extra.resource ? { resource: extra.resource } : {}),
      ...(extra.idempotencyKey ? { idempotencyKey: extra.idempotencyKey } : {}),
      body,
    }
  }

  /** One Dev operation's value; a refusal is a step failure with a fixed code. */
  const dev = async (
    scope: Scope,
    operation: DevOperation,
    body: Record<string, unknown>,
    extra?: Readonly<{ resource?: DevResourceBinding; idempotencyKey?: string }>
  ): Promise<Record<string, unknown>> => {
    let reply: DevReply
    try {
      reply = await options.dev.dispatch(command(scope, operation, body, extra))
    } catch {
      throw new StepFailure('STEP_DEV_UNAVAILABLE')
    }
    if (!reply.ok || !isRecord(reply.value)) throw new StepFailure('STEP_LAUNCH_REFUSED')
    return reply.value
  }

  /** The workspace the worker serves now, with its scope and checkout, or undefined to idle. */
  const serving = () => {
    const host = options.host()
    if (!host || !host.ready()) return undefined
    const chosen = settings.workspaces[host.workspaceId]
    const scope = options.dev.scope()
    if (!chosen || !scope || scope.workspaceId !== host.workspaceId) return undefined
    return { workspaceId: host.workspaceId, scope, worktreeId: chosen.worktreeId }
  }

  const checkoutsIn = async (scope: Scope) => {
    const page = await dev(scope, 'dev.worktree.list', {
      archived: false,
      limit: CHECKOUT_LIST_LIMIT,
    })
    return (Array.isArray(page.items) ? page.items : []).filter(isRecord)
  }

  /** Runs one claimed step to its outcome. */
  const run = async (
    scope: Scope,
    worktreeId: string,
    claim: Claim
  ): Promise<Omit<UserWorkflowStepReport, 'runId' | 'stepId' | 'attempt'>> => {
    const checkout = (await checkoutsIn(scope)).find((item) => item.id === worktreeId)
    if (!checkout || typeof checkout.projectId !== 'string' || typeof checkout.repoId !== 'string')
      throw new StepFailure('STEP_CHECKOUT_MISSING')
    // One attempt is one session: a repeat of this create after a lost answer is the same one.
    const key = `workflow-step:${claim.runId}:${claim.stepId}:${claim.attempt}`
    const session = await dev(
      scope,
      'dev.session.create',
      { projectId: checkout.projectId, repoId: checkout.repoId, worktreeId },
      { idempotencyKey: key }
    )
    const runtimeSessionId = session.id
    const generation = session.generation
    if (typeof runtimeSessionId !== 'string' || typeof generation !== 'number')
      throw new StepFailure('STEP_LAUNCH_REFUSED')
    if (current) current = { ...current, runtimeSessionId }
    const resource = { kind: 'runtime_session', id: runtimeSessionId, generation }
    await dev(
      scope,
      'dev.session.rename',
      {
        runtimeSessionId,
        expectedGeneration: generation,
        displayName: `Workflow · ${claim.title}`.slice(0, 120),
      },
      { resource }
    ).catch(() => undefined)
    const launched = await dev(
      scope,
      'dev.session.launchDefault',
      {
        runtimeSessionId,
        expectedGeneration: generation,
        agentProfileId: DEVICE_LEAD_PROFILE_PIN.profileId,
        agentProfileVersion: 1,
        initialPrompt: claim.prompt,
        attachTerminal: true,
      },
      { resource, idempotencyKey: `${key}:launch` }
    )
    const harnessRunId = launched.id
    if (typeof harnessRunId !== 'string') throw new StepFailure('STEP_LAUNCH_REFUSED')
    const outputReference = `dev-session:${runtimeSessionId}`
    const started = now()
    let seenWorking = false
    for (;;) {
      // `stop()` may run while this step waits between reads.
      if (isStopped()) throw new StepFailure('STEP_WORKER_STOPPED')
      if (now() >= claim.leaseExpiresAt - LEASE_MARGIN_MS)
        return {
          outcome: 'failed',
          failureCode: 'STEP_TIMED_OUT',
          summary: 'The agent was still working when the step ran out of time.',
          outputReference,
        }
      let state: unknown
      try {
        const page = await dev(scope, 'dev.harness.runs', { runtimeSessionId, limit: 20 })
        const items = Array.isArray(page.items) ? page.items.filter(isRecord) : []
        state = items.find((item) => item.id === harnessRunId)?.state
      } catch {
        state = undefined
      }
      if (state === 'working' || state === 'awaiting_approval') seenWorking = true
      if (
        state === 'completed' ||
        (state === 'awaiting_input' && (seenWorking || now() - started >= FIRST_TURN_GRACE_MS))
      )
        return {
          outcome: 'succeeded',
          summary: 'The agent finished its turn in a Dev session on this computer.',
          outputReference,
        }
      if (state === 'failed' || state === 'cancelled' || state === 'disconnected')
        return {
          outcome: 'failed',
          failureCode: `STEP_AGENT_${state.toUpperCase()}`,
          summary: `The agent's run ended ${state}.`,
          outputReference,
        }
      await sleep(watchEvery)
    }
  }

  /** One pass: when idle and serving, claim a step and run it to its report. */
  const tick = async (): Promise<void> => {
    if (current || stopped) return
    const serve = serving()
    if (!serve) return
    let raw: Record<string, unknown> | undefined
    try {
      raw = await options.lane.claim(serve.workspaceId)
    } catch {
      return
    }
    const claim = raw && decodeClaim(raw)
    if (!claim) return
    current = {
      runId: claim.runId,
      stepId: claim.stepId,
      title: claim.title,
      startedAt: new Date(now()).toISOString(),
    }
    let result: Omit<UserWorkflowStepReport, 'runId' | 'stepId' | 'attempt'>
    try {
      result = await run(serve.scope, serve.worktreeId, claim)
    } catch (error) {
      const code = error instanceof StepFailure ? error.code : 'STEP_WORKER_FAILED'
      result = { outcome: 'failed', failureCode: code, summary: 'The step could not start.' }
    }
    try {
      await options.lane.report(serve.workspaceId, {
        runId: claim.runId,
        stepId: claim.stepId,
        attempt: claim.attempt,
        ...result,
      })
    } catch {
      // The lease lapsed or the run was cancelled meanwhile: the Control Plane already moved on.
    }
    last = {
      runId: claim.runId,
      stepId: claim.stepId,
      title: claim.title,
      outcome: result.outcome,
      ...(result.failureCode ? { failureCode: result.failureCode } : {}),
      at: new Date(now()).toISOString(),
    }
    current = undefined
  }

  const control: UserWorkflowWorkerControl = {
    async status(workspaceId) {
      const chosen = settings.workspaces[workspaceId]
      return {
        enabled: chosen !== undefined,
        ...(chosen ? { worktreeId: chosen.worktreeId } : {}),
        ...(current ? { current } : {}),
        ...(last ? { last } : {}),
      }
    },
    async configure(workspaceId, input) {
      const workspaces = { ...settings.workspaces }
      if (input.worktreeId === null) delete workspaces[workspaceId]
      else {
        const scope = options.dev.scope()
        if (typeof input.worktreeId !== 'string' || !scope || scope.workspaceId !== workspaceId)
          throw new UserWorkflowRefusal('invalid_request')
        const known = (await checkoutsIn(scope)).some((item) => item.id === input.worktreeId)
        if (!known) throw new UserWorkflowRefusal('invalid_request')
        workspaces[workspaceId] = { worktreeId: input.worktreeId }
      }
      settings = { v: 1, workspaces }
      options.settings.save(settings)
      return control.status(workspaceId)
    },
    async checkouts(workspaceId) {
      const scope = options.dev.scope()
      if (!scope || scope.workspaceId !== workspaceId) return { checkouts: [] }
      const items = await checkoutsIn(scope).catch(() => [])
      return {
        checkouts: items
          .filter((item) => typeof item.id === 'string')
          .map((item) => ({ worktreeId: item.id as string, label: checkoutLabel(item) }))
          .toSorted((left, right) => left.label.localeCompare(right.label)),
      }
    },
  }

  return {
    control,
    tick,
    start() {
      stopped = false
      if (timer) return
      timer = setInterval(() => void tick(), options.claimEveryMs ?? CLAIM_EVERY_MS)
      ;(timer as { unref?: () => void }).unref?.()
    },
    stop() {
      stopped = true
      if (timer) clearInterval(timer)
      timer = undefined
    },
  }
}
