// This machine's step worker for automations (adea#400; Workflows until adea#445). The Pi host's
// Control Plane queues each agent step of a run until a worker claims it under a lease
// (`user-workflow.step.claim`). This worker, once the person picks a checkout for it in
// Settings › Machines › Octy › Automations, claims one step at a time and runs it as an ordinary
// Dev session in that checkout: `dev.session.create`, then `dev.session.launchDefault` with the step's prompt,
// through the Dev Runtime's in-process lane in this machine's own scope, exactly as the window
// starts a session. The session stays in Dev for the person to read and continue.
//
// The step is done when the agent finishes its turn (the run waits for input) or the run ends; a
// run that fails, is cancelled or loses its harness fails the step. The report carries the outcome,
// a fixed sentence and the session's id as its output reference, never the agent's words or files.
// The one exception is a step that declares a typed output (control-plane#216): its prompt asks the
// agent to write those fields as one JSON object to a file under `.adea/automation-output/` in the
// checkout. The worker reads that file once the turn ends (a plain file inside the checkout, no
// link, at most 64 KB), checks it against the declaration, reports only the declared fields, and
// deletes it. A missing or wrong file fails the step (STEP_OUTPUT_MISSING, STEP_OUTPUT_INVALID).
// A run still working when the lease is about to lapse has its agent stopped and is reported failed
// (STEP_TIMED_OUT), so the Control Plane can retry it within the step's maxAttempts without two
// agents working at once; the session itself stays.
//
// Which harness runs the step: the machine's launch default (`dev.session.launchDefault`) when the
// person set one, as a project or global default, a device default, or their own Pi. Without any,
// launchDefault refuses, and the step starts where the window would start a chat with nothing
// picked: the first launchable harness in Adea's default order (`HARNESS_FAMILY_ORDER`), through
// `dev.session.launchHarness`. Before this, every step on a machine without a launch default (one
// with Claude Code but no Pi, say) failed as STEP_LAUNCH_REFUSED while its chats sent fine (#400).
// Every failed attempt is written to the shell log with the Dev operation and its refusal, since
// the report itself carries only the code.
//
// Built-in automations (adea#446) never become a Dev session: after each claim the worker asks the
// host whose automation it is, and a built-in's step is settled by the shell itself, from its
// declared inputs or the apps it reads (built-in-steps.ts). When the host does not answer that,
// nothing starts.
//
// Stopping: an agent that was stopped ends its run, and a step whose agent was stopped or lost
// never starts another one, whatever attempts it has left. A run cancelled on the host while its
// agent works stops that agent. Every stop reads the session as it is now (`stopStepAgent`): a
// launch alone moves its generation on, and a session the person has since given another agent is
// left alone.
//
// Quitting mid-step: `stop()` reports the attempt as STEP_WORKER_STOPPED, which the Control Plane
// takes as the attempt handed back (it waits for a worker again without using up an attempt). The
// claim is also written to the settings file while it runs, so when the app was killed before that
// report went out, the next start hands it back the same way instead of leaving it to its lease.
// A step that ended keeps its result there too, and a host that did not answer is told it again.
// An agent outlives the app in its terminal, so handing a step back stops its agent first: the
// next attempt would work in the same checkout beside it.
//
// A step that ended while the host could not be reached is not handed back: its outcome is kept with
// the claim and reported on a later pass, so finished work is never done a second time.
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs'
import { randomBytes, randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'

import {
  devOperationDefinitions,
  type DevCommand,
  type DevError,
  type DevOperation,
  type DevReply,
  type DevResourceBinding,
  type Scope,
} from '../../../../../packages/types/src/dev-runtime'
import { DEVICE_LEAD_PROFILE_PIN } from '../../../../../packages/types/src/device-lead-profile'
import { HARNESS_FAMILY_ORDER } from '../../../../../packages/types/src/harness-catalog'
import { writeFileDurably } from '../durable-file'
import { isNewerFormat, readSaved, setAsideUnusable } from '../set-aside'
import { runBuiltInStep } from './built-in-steps'
import { readBriefSources, type BriefRead } from './morning-brief'
import { isRecord, type PiDeviceLocalHost } from './local-credentials'
import {
  AutomationRefusal,
  isHostRefusal,
  type AutomationRunEvidence,
  type AutomationStepLane,
  type AutomationStepReport,
  type AutomationWorkerControl,
} from './local-automations'

const RUN_ID = /^uwr_[0-9A-HJKMNP-TV-Z]{26}$/
const AUTOMATION_ID = /^uwf_[0-9A-HJKMNP-TV-Z]{26}$/
const STEP_ID = /^[a-z][a-z0-9-]{0,63}$/
/** How often an idle worker asks for a step. */
const CLAIM_EVERY_MS = 15_000
/** How often a running step's harness run is read. */
const WATCH_EVERY_MS = 5_000
/** How often the host is asked whether a running step's run was cancelled. */
const RUN_CHECK_EVERY_MS = 5_000
/** A stop refused because the session moved on meanwhile is tried again on what it is now. */
const STOP_TRIES = 10
const STOP_RETRY_MS = 1_000
/** How long a result is still offered once its lease lapsed to a ready host that does not take it. */
const LAPSED_RESULT_MS = 10 * 60_000
const ENDED_STATES: ReadonlySet<unknown> = new Set([
  'completed',
  'failed',
  'cancelled',
  'disconnected',
])
/** One item of a listed page, by its id. */
const itemOf = (page: Record<string, unknown>, id: string) =>
  (Array.isArray(page.items) ? page.items.filter(isRecord) : []).find((item) => item.id === id)
/** How an attempt ended when its agent was stopped or lost: no later attempt starts another. */
const NO_SECOND_AGENT: ReadonlySet<string> = new Set([
  'STEP_AGENT_CANCELLED',
  'STEP_AGENT_DISCONNECTED',
  'STEP_AGENT_INTERRUPTED',
])
/**
 * A turn that reads as finished is asked about again after this long: the terminal says the agent
 * waits, or ended, a moment before the harness's own session says its turn was stopped.
 */
const TURN_END_SETTLE_MS = 1_000
/** A step is reported this long before its lease lapses, so the report still counts. */
const LEASE_MARGIN_MS = 60_000
/**
 * Waiting for input before the agent was ever seen working counts as done only after this long: a
 * harness may wait for input for a moment before the first prompt lands.
 */
const FIRST_TURN_GRACE_MS = 2 * 60_000
const CHECKOUT_LIST_LIMIT = 200
/** Where in the checkout an agent writes a step's declared output, and how large it may be. */
const OUTPUT_DIRECTORY = ['.adea', 'automation-output'] as const
const OUTPUT_MAX_BYTES = 64 * 1024
const OUTPUT_FIELD_NAME = /^[a-z][a-zA-Z0-9_]{0,63}$/
const OUTPUT_MAX_FIELDS = 16
const OUTPUT_MAX_TEXT = 4000
/** How long the count of apps the brief can read is kept before the apps are asked again. */
const BRIEF_SOURCES_FRESH_MS = 60_000

type OutputField = Readonly<{
  name: string
  type: 'string' | 'number' | 'boolean'
  required: boolean
}>
type OutputValues = Readonly<Record<string, string | number | boolean>>

/** The attempt this machine holds, kept on disk until it is reported. */
type Held = Readonly<{
  workspaceId: string
  runId: string
  stepId: string
  attempt: number
  leaseExpiresAt: number
  /** The agent it started, once it has: an agent outlives the app, so the next start stops it. */
  agent?: StepAgent
  /** How the step ended, when the host could not be told yet. */
  result?: StepResult
}>

/** One attempt's agent: its Dev session and its run there. */
type StepAgent = Readonly<{ runtimeSessionId: string; harnessRunId: string }>

type Settings = Readonly<{
  v: 1
  workspaces: Readonly<Record<string, { worktreeId: string }>>
  held?: Held
}>

type StepResult = Omit<AutomationStepReport, 'runId' | 'stepId' | 'attempt'>

const runIsActive = (run: AutomationRunEvidence) =>
  run.state === 'queued' || run.state === 'running'

type Claim = Readonly<{
  workflowId: string
  runId: string
  stepId: string
  title: string
  prompt: string
  attempt: number
  leaseExpiresAt: number
  /** The step's declared output, when it has one. */
  output?: readonly OutputField[]
}>

export type AutomationStepActivity = Readonly<{
  runId: string
  stepId: string
  title: string
  startedAt: string
  runtimeSessionId?: string
}>

export type AutomationStepOutcome = Readonly<{
  runId: string
  stepId: string
  title: string
  outcome: 'succeeded' | 'failed'
  failureCode?: string
  at: string
}>

export type AutomationStepWorkerDev = Readonly<{
  /** This window's scope; the worker runs only while it is the host's workspace. */
  scope(): Scope | undefined
  /** The Dev Runtime's in-process lane. */
  dispatch(command: DevCommand): Promise<DevReply>
}>

class StepFailure extends Error {
  constructor(
    readonly code: string,
    /** What went wrong, for the shell log only: never reported. */
    readonly detail?: string,
    /** The Dev refusal behind it, when the runtime refused an operation. */
    readonly refusal?: DevError
  ) {
    super(code)
  }
}

/** The app is quitting and the step's agent may still run: the next start stops it (`Held.agent`). */
class AgentStillRunning extends Error {}

/** One line of a Dev refusal for the log: its code and message, nothing the agent wrote. */
function refusalText(operation: DevOperation, error: DevError | undefined): string {
  if (!error) return `${operation} answered without a value`
  return `${operation} refused: ${error.code}: ${error.message.replace(/\s+/g, ' ').slice(0, 300)}`
}

/**
 * launchDefault's refusal when no default exists at all on this machine: no project, global or
 * device default and no Pi of the person's own. A default that exists but cannot launch refuses
 * with another reason (or remediation), and that refusal stands: nothing else is started instead.
 */
function noLaunchDefault(error: DevError | undefined): boolean {
  return (
    error?.code === 'capability_unavailable' && error.remediation?.action === 'dev.harness.install'
  )
}

type LaunchInstallation = Readonly<{ id: string; family: string; acp: boolean }>

const knownFamily = (family: unknown): family is string =>
  typeof family === 'string' && HARNESS_FAMILY_ORDER.some((each) => each === family)

/**
 * The installations a chat could start on, as the window reads them (dev-launch-decision.ts): an
 * eligible one, or one held back only for being unavailable right now, of a family Adea knows.
 */
function launchInstallations(value: Record<string, unknown>): {
  installations: LaunchInstallation[]
  stale: boolean
} {
  const items = Array.isArray(value.items) ? value.items : []
  const freshness = Array.isArray(value.freshness) ? value.freshness : []
  const installations: LaunchInstallation[] = []
  let stale = false
  items.forEach((item, index) => {
    if (!isRecord(item) || typeof item.id !== 'string' || !knownFamily(item.family)) return
    if (freshness[index] === 'stale') stale = true
    const eligibility = isRecord(item.eligibility) ? item.eligibility : {}
    const blockers = Array.isArray(eligibility.blockers) ? eligibility.blockers : []
    const launchable =
      eligibility.eligible === true ||
      (item.health !== 'unhealthy' &&
        blockers.length > 0 &&
        blockers.every((blocker) => isRecord(blocker) && blocker.code === 'unavailable'))
    if (launchable)
      installations.push({
        id: item.id,
        family: item.family,
        acp: item.acpAvailability === 'available',
      })
  })
  return { installations, stale }
}

/** The first installation in Adea's default family order. */
function preferredInstallation(
  installations: readonly LaunchInstallation[]
): LaunchInstallation | undefined {
  for (const family of HARNESS_FAMILY_ORDER) {
    const found = installations.find((installation) => installation.family === family)
    if (found) return found
  }
  return undefined
}

function decodeResult(value: unknown): StepResult | undefined {
  if (!isRecord(value) || (value.outcome !== 'succeeded' && value.outcome !== 'failed'))
    return undefined
  const { summary, outputReference, failureCode, output } = value
  return {
    outcome: value.outcome,
    ...(typeof summary === 'string' ? { summary } : {}),
    ...(typeof outputReference === 'string' ? { outputReference } : {}),
    ...(typeof failureCode === 'string' ? { failureCode } : {}),
    // The host checks the fields again against the step's declaration.
    ...(isRecord(output) ? { output: output as OutputValues } : {}),
  }
}

function decodeHeld(value: unknown): Held | undefined {
  if (
    !isRecord(value) ||
    typeof value.workspaceId !== 'string' ||
    typeof value.runId !== 'string' ||
    !RUN_ID.test(value.runId) ||
    typeof value.stepId !== 'string' ||
    !STEP_ID.test(value.stepId) ||
    typeof value.attempt !== 'number' ||
    !Number.isInteger(value.attempt) ||
    value.attempt < 1 ||
    typeof value.leaseExpiresAt !== 'number' ||
    !Number.isFinite(value.leaseExpiresAt)
  )
    return undefined
  const agent = isRecord(value.agent) ? value.agent : {}
  const result = decodeResult(value.result)
  return {
    workspaceId: value.workspaceId,
    runId: value.runId,
    stepId: value.stepId,
    attempt: value.attempt,
    leaseExpiresAt: value.leaseExpiresAt,
    ...(typeof agent.runtimeSessionId === 'string' && typeof agent.harnessRunId === 'string'
      ? {
          agent: { runtimeSessionId: agent.runtimeSessionId, harnessRunId: agent.harnessRunId },
        }
      : {}),
    ...(result ? { result } : {}),
  }
}

function decodeSettings(value: unknown): Settings {
  if (!isRecord(value) || value.v !== 1 || !isRecord(value.workspaces))
    return { v: 1, workspaces: {} }
  const workspaces: Record<string, { worktreeId: string }> = {}
  for (const [workspaceId, entry] of Object.entries(value.workspaces))
    if (isRecord(entry) && typeof entry.worktreeId === 'string' && entry.worktreeId.length > 0)
      workspaces[workspaceId] = { worktreeId: entry.worktreeId }
  const held = decodeHeld(value.held)
  return { v: 1, workspaces, ...(held ? { held } : {}) }
}

type SettingsFile = Readonly<{ value?: unknown; problem?: 'damaged' | 'unavailable' }>

/** A settings file's value, or why it has none: damaged, or a newer version's or unreadable now. */
function readSettingsFile(at: string): SettingsFile {
  let text: string | undefined
  try {
    text = readSaved(at)
  } catch {
    return { problem: 'unavailable' }
  }
  if (text === undefined) return {}
  try {
    const value: unknown = JSON.parse(text)
    if (!isRecord(value)) return { problem: 'damaged' }
    if (isNewerFormat(value.v, 1)) return { problem: 'unavailable' }
    return value.v === 1 ? { value } : { problem: 'damaged' }
  } catch {
    return { problem: 'damaged' }
  }
}

/**
 * The worker's choices kept in one owner-only file. A file still at `legacyPath` (its name before
 * adea#445) is read once, written to `path` and removed, so the chosen checkout and any attempt
 * still held survive the rename. A damaged file is set aside before the next save; one that
 * could not be read or is a newer version's is never saved over, since its choices were not seen.
 */
export function automationStepWorkerFile(path: string, legacyPath?: string) {
  let problem: SettingsFile['problem']
  return {
    load(): unknown {
      const current = readSettingsFile(path)
      problem = current.problem
      if (current.value !== undefined || problem || !legacyPath) return current.value
      const legacy = readSettingsFile(legacyPath).value
      if (legacy === undefined) return undefined
      try {
        writeFileDurably(path, `${JSON.stringify(legacy)}\n`, { mode: 0o600 })
        rmSync(legacyPath, { force: true })
      } catch {
        // Not moved this time: the legacy file stays and is read again on the next start.
      }
      return legacy
    },
    save(value: unknown) {
      if (problem === 'unavailable') throw new Error('AUTOMATION_SETTINGS_UNAVAILABLE')
      if (problem === 'damaged') setAsideUnusable(path)
      problem = undefined
      writeFileDurably(path, `${JSON.stringify(value)}\n`, { mode: 0o600 })
    },
  }
}

function decodeOutput(value: unknown): readonly OutputField[] | undefined {
  if (!isRecord(value) || !Array.isArray(value.fields)) return undefined
  const fields = value.fields.filter(isRecord)
  if (fields.length === 0 || fields.length > OUTPUT_MAX_FIELDS) return undefined
  if (fields.length !== value.fields.length) return undefined
  const decoded: OutputField[] = []
  for (const field of fields) {
    if (
      typeof field.name !== 'string' ||
      !OUTPUT_FIELD_NAME.test(field.name) ||
      (field.type !== 'string' && field.type !== 'number' && field.type !== 'boolean') ||
      typeof field.required !== 'boolean' ||
      decoded.some((known) => known.name === field.name)
    )
      return undefined
    decoded.push({ name: field.name, type: field.type, required: field.required })
  }
  return decoded
}

function decodeClaim(value: Record<string, unknown>): Claim | undefined {
  const lease = typeof value.leaseExpiresAt === 'string' ? Date.parse(value.leaseExpiresAt) : NaN
  const output = value.output === undefined ? undefined : decodeOutput(value.output)
  if (value.output !== undefined && !output) return undefined
  if (
    typeof value.runId !== 'string' ||
    !RUN_ID.test(value.runId) ||
    typeof value.workflowId !== 'string' ||
    !AUTOMATION_ID.test(value.workflowId) ||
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
    workflowId: value.workflowId,
    runId: value.runId,
    stepId: value.stepId,
    title: value.title,
    prompt: value.prompt,
    attempt: value.attempt,
    leaseExpiresAt: lease,
    ...(output ? { output } : {}),
  }
}

const TYPE_WORDS: Readonly<Record<OutputField['type'], string>> = {
  string: 'text',
  number: 'a number',
  boolean: 'true or false',
}

/** The output file's name for one attempt, relative to the checkout. */
function outputFile(claim: Claim): string {
  return join(...OUTPUT_DIRECTORY, `${claim.runId}-${claim.stepId}-${claim.attempt}.json`)
}

/** The step's prompt, with the request for its declared output when it has one. */
function stepPrompt(claim: Claim): string {
  if (!claim.output) return claim.prompt
  const fields = claim.output.map(
    (field) =>
      `- ${field.name}: ${TYPE_WORDS[field.type]}${field.required ? '' : ' (optional; leave it out if you have no value)'}`
  )
  return [
    claim.prompt,
    '',
    `When you are done, write your result as one JSON object to the file ${outputFile(claim)} in this checkout (create the folder if needed). Use exactly these fields:`,
    ...fields,
    `Keep each text under ${OUTPUT_MAX_TEXT} characters. Put nothing else in that file.`,
  ].join('\n')
}

/** The declared fields of one value, or why it does not match the declaration. */
function checkOutput(fields: readonly OutputField[], value: unknown): OutputValues | undefined {
  if (!isRecord(value)) return undefined
  const declared = new Map(fields.map((field) => [field.name, field]))
  if (Object.keys(value).some((key) => !declared.has(key))) return undefined
  const out: Record<string, string | number | boolean> = {}
  for (const field of fields) {
    const entry = value[field.name]
    if (entry === undefined || entry === null) {
      if (field.required) return undefined
      continue
    }
    if (field.type === 'number' ? !Number.isFinite(entry) : typeof entry !== field.type)
      return undefined
    if (typeof entry === 'string' && entry.length > OUTPUT_MAX_TEXT) return undefined
    out[field.name] = entry as string | number | boolean
  }
  return out
}

/**
 * Reads the output file an agent wrote in the checkout; `remove` deletes it, once its values are
 * kept. Only a plain file inside the checkout counts: a link, or a folder that leads elsewhere, is
 * refused without being read.
 */
function takeOutput(
  root: string,
  claim: Claim & { output: readonly OutputField[] }
): { output: OutputValues; remove?: () => void } | { failureCode: string; remove?: () => void } {
  const path = join(root, outputFile(claim))
  const remove = () => rmSync(path, { force: true })
  let stat: ReturnType<typeof lstatSync>
  let inside: boolean
  try {
    stat = lstatSync(path)
    inside = realpathSync(dirname(path)) === join(realpathSync(root), ...OUTPUT_DIRECTORY)
  } catch {
    return { failureCode: 'STEP_OUTPUT_MISSING' }
  }
  // A folder that leads out of the checkout is left alone: nothing there is read or removed.
  if (!inside) return { failureCode: 'STEP_OUTPUT_INVALID' }
  try {
    if (!stat.isFile() || stat.size > OUTPUT_MAX_BYTES)
      return { failureCode: 'STEP_OUTPUT_INVALID', remove }
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    let text: string
    try {
      if (fstatSync(fd).size > OUTPUT_MAX_BYTES)
        return { failureCode: 'STEP_OUTPUT_INVALID', remove }
      text = readFileSync(fd, 'utf8')
    } finally {
      closeSync(fd)
    }
    const output = checkOutput(claim.output, JSON.parse(text))
    return output ? { output, remove } : { failureCode: 'STEP_OUTPUT_INVALID', remove }
  } catch {
    return { failureCode: 'STEP_OUTPUT_INVALID', remove }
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

export function createAutomationStepWorker(options: {
  lane: AutomationStepLane
  dev: AutomationStepWorkerDev
  host: () => PiDeviceLocalHost | undefined
  /** Whether a run's last turn was stopped before it finished, as its harness says (adea#499). */
  turnStopped?: (harnessRunId: string) => boolean
  /** Whether a run's first message, the step's prompt, never reached its agent. */
  promptUnsent?: (harnessRunId: string) => boolean
  /** Where the chosen checkout per workspace is kept (`automationStepWorkerFile`). */
  settings: Readonly<{ load(): unknown; save(value: unknown): void }>
  /** The shell log: one line per failed attempt, with the reason. */
  log?: (line: string) => void
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  claimEveryMs?: number
  watchEveryMs?: number
}) {
  const log = (line: string) => {
    try {
      options.log?.(`automation step worker: ${line}`)
    } catch {
      // A log that cannot be written never changes the step's outcome.
    }
  }
  const now = () => options.now?.() ?? Date.now()
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const watchEvery = options.watchEveryMs ?? WATCH_EVERY_MS
  let settings = decodeSettings(options.settings.load())
  let current: AutomationStepActivity | undefined
  let last: AutomationStepOutcome | undefined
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
    } catch (error) {
      throw new StepFailure(
        'STEP_DEV_UNAVAILABLE',
        `${operation} did not answer: ${error instanceof Error ? error.message : String(error)}`
      )
    }
    if (!reply.ok)
      throw new StepFailure('STEP_LAUNCH_REFUSED', refusalText(operation, reply.error), reply.error)
    if (!isRecord(reply.value))
      throw new StepFailure('STEP_LAUNCH_REFUSED', refusalText(operation, undefined))
    return reply.value
  }

  /** The brief's reads, in this machine's own scope (morning-brief.ts). */
  const briefRead =
    (scope: Scope): BriefRead =>
    (operation, body, resource) =>
      dev(scope, operation, body, resource && { resource })

  let sources: { workspaceId: string; at: number; count: Promise<number> } | undefined
  /**
   * How many connected apps the brief can read now, asked again at most once a minute. An app that
   * did not answer counts: only the run can tell, and it says so when the app is still silent.
   */
  const briefSources = (workspaceId: string): Promise<number> => {
    const scope = options.dev.scope()
    if (!scope || scope.workspaceId !== workspaceId) return Promise.resolve(0)
    if (sources?.workspaceId !== workspaceId || now() - sources.at >= BRIEF_SOURCES_FRESH_MS)
      sources = {
        workspaceId,
        at: now(),
        count: readBriefSources(briefRead(scope)).then(
          (read) => read.accounts.size + read.unread.length,
          () => 0
        ),
      }
    return sources.count
  }

  /**
   * Where a chat with nothing picked would start: the first launchable installation in the default
   * order. An empty or stale inventory is looked at again first (detection only, nothing is run),
   * as the window does, since the inventory is filled only by a scan.
   */
  const fallbackInstallation = async (scope: Scope): Promise<LaunchInstallation | undefined> => {
    const read = await dev(scope, 'dev.harness.inventory', {})
    const first = launchInstallations(read)
    if (first.installations.length > 0 && !first.stale)
      return preferredInstallation(first.installations)
    const refreshed = await dev(scope, 'dev.harness.inventoryRefresh', { probe: 'none' })
    return preferredInstallation(launchInstallations(refreshed).installations)
  }

  /** Starts the step's agent: the launch default, else the harness a chat would start on. */
  const launch = async (
    scope: Scope,
    session: Readonly<{ runtimeSessionId: string; generation: number }>,
    resource: DevResourceBinding,
    claim: Claim,
    key: string
  ): Promise<Record<string, unknown>> => {
    const body = {
      runtimeSessionId: session.runtimeSessionId,
      expectedGeneration: session.generation,
      agentProfileId: DEVICE_LEAD_PROFILE_PIN.profileId,
      agentProfileVersion: 1,
      initialPrompt: stepPrompt(claim),
    }
    try {
      return await dev(
        scope,
        'dev.session.launchDefault',
        { ...body, attachTerminal: true },
        { resource, idempotencyKey: `${key}:launch` }
      )
    } catch (error) {
      if (!(error instanceof StepFailure) || !noLaunchDefault(error.refusal)) throw error
    }
    const installation = await fallbackInstallation(scope)
    if (!installation)
      throw new StepFailure(
        'STEP_LAUNCH_REFUSED',
        'no launch default is set and no harness that can start a session is installed here'
      )
    log(
      `run ${claim.runId} step ${claim.stepId}: no launch default here, starting ${installation.family} (${installation.id})`
    )
    // An ACP harness runs as its own process; any other runs in the session's terminal.
    return dev(
      scope,
      'dev.session.launchHarness',
      { ...body, harnessInstallationId: installation.id, attachTerminal: !installation.acp },
      { resource, idempotencyKey: `${key}:launch-harness` }
    )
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

  /**
   * Settles one claimed step. Whose automation it is and how the step ended before are read first,
   * and an agent starts only once both are known; undefined when the run has settled meanwhile.
   */
  const run = async (
    workspaceId: string,
    scope: Scope,
    worktreeId: string,
    claim: Claim
  ): Promise<StepResult | undefined> => {
    let builtIn: string | undefined
    let evidence: AutomationRunEvidence
    try {
      builtIn = await options.lane.builtIn(workspaceId, claim.workflowId)
      evidence = await options.lane.readRun(workspaceId, claim.workflowId, claim.runId)
    } catch (error) {
      log(
        `run ${claim.runId} step ${claim.stepId}: the host did not say whose automation this is (${error instanceof Error ? error.message : String(error)}); handing the step back`
      )
      throw new StepFailure('STEP_WORKER_STOPPED')
    }
    if (!runIsActive(evidence)) return undefined
    if (builtIn !== undefined)
      return runBuiltInStep(builtIn, claim, evidence.steps, briefRead(scope))
    const before = evidence.steps.find((step) => step.stepId === claim.stepId)?.failureCode
    if (before !== undefined && NO_SECOND_AGENT.has(before))
      return {
        outcome: 'failed',
        failureCode: before,
        summary: 'The agent was stopped or lost before, so no other agent was started.',
      }
    return runAgent(workspaceId, scope, worktreeId, claim)
  }

  /** Whether the host has settled the run; a host that does not answer has not said so. */
  const runSettled = async (workspaceId: string, claim: Claim): Promise<boolean> => {
    try {
      return !runIsActive(await options.lane.readRun(workspaceId, claim.workflowId, claim.runId))
    } catch {
      return false
    }
  }

  /**
   * Stops one attempt's agent, and only that one: the session is read as it is now, since its
   * generation moved on when the agent started (and may again), and it is left alone once the run
   * ended or the session works for another run (the person took it over). Answers why the agent may
   * still be running, or undefined when it is not.
   */
  const stopStepAgent = async (scope: Scope, agent: StepAgent): Promise<string | undefined> => {
    const { runtimeSessionId, harnessRunId } = agent
    let refused = 'it could not be read'
    for (let attempt = 0; attempt < STOP_TRIES; attempt += 1) {
      if (attempt > 0) await sleep(STOP_RETRY_MS)
      try {
        const [sessions, runs] = await Promise.all([
          dev(scope, 'dev.session.list', { runtimeSessionId, limit: 1 }),
          dev(scope, 'dev.harness.runs', { runtimeSessionId, limit: 20 }),
        ])
        const session = itemOf(sessions, runtimeSessionId)
        const agentRun = itemOf(runs, harnessRunId)
        if (!agentRun || ENDED_STATES.has(agentRun.state)) return undefined
        // An archived or deleted session took its agent with it.
        if (!session || typeof session.generation !== 'number') return undefined
        if (session.activeHarnessRunId !== undefined && session.activeHarnessRunId !== harnessRunId)
          return undefined
        const generation = session.generation
        const stoppedRun = await dev(
          scope,
          'dev.session.cancelHarness',
          { runtimeSessionId, expectedGeneration: generation, harnessRunId },
          { resource: { kind: 'runtime_session', id: runtimeSessionId, generation } }
        )
        return stoppedRun.state === 'disconnected'
          ? 'the stop was sent, but nothing confirmed that it ended'
          : undefined
      } catch (error) {
        refused = error instanceof StepFailure ? (error.detail ?? error.code) : String(error)
      }
    }
    return refused
  }

  /** `stopStepAgent`, with a line in the log when the agent may still be running. */
  const stopAgentOf = async (
    scope: Scope,
    step: Readonly<{ runId: string; stepId: string }>,
    agent: StepAgent,
    why: string
  ): Promise<boolean> => {
    const running = await stopStepAgent(scope, agent)
    if (running !== undefined)
      log(`run ${step.runId} step ${step.stepId}: ${why}, but its agent did not stop (${running})`)
    return running === undefined
  }

  /** Runs one step of the person's own automation as a Dev session, to its outcome. */
  const runAgent = async (
    workspaceId: string,
    scope: Scope,
    worktreeId: string,
    claim: Claim
  ): Promise<StepResult | undefined> => {
    const checkout = (await checkoutsIn(scope)).find((item) => item.id === worktreeId)
    if (!checkout || typeof checkout.projectId !== 'string' || typeof checkout.repoId !== 'string')
      throw new StepFailure(
        'STEP_CHECKOUT_MISSING',
        `checkout ${worktreeId} is not among this machine's checkouts`
      )
    const root = typeof checkout.canonicalRoot === 'string' ? checkout.canonicalRoot : undefined
    if (claim.output && !root)
      throw new StepFailure('STEP_CHECKOUT_MISSING', `checkout ${worktreeId} has no folder`)
    // One attempt is one session: a repeat of this create after a lost answer is the same one.
    // The pre-rename key, kept so an attempt that spans the upgrade still reuses its session.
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
      throw new StepFailure('STEP_LAUNCH_REFUSED', 'dev.session.create answered without a session')
    if (current) current = { ...current, runtimeSessionId }
    const resource: DevResourceBinding = {
      kind: 'runtime_session',
      id: runtimeSessionId,
      generation,
    }
    await dev(
      scope,
      'dev.session.rename',
      {
        runtimeSessionId,
        expectedGeneration: generation,
        displayName: `Automation · ${claim.title}`.slice(0, 120),
      },
      { resource }
    ).catch(() => undefined)
    // Cancelled while the session was being made: its agent never starts.
    if (await runSettled(workspaceId, claim)) return undefined
    const launched = await launch(scope, { runtimeSessionId, generation }, resource, claim, key)
    const harnessRunId = launched.id
    if (typeof harnessRunId !== 'string')
      throw new StepFailure('STEP_LAUNCH_REFUSED', 'the launch answered without a harness run')
    const agent: StepAgent = { runtimeSessionId, harnessRunId }
    if (settings.held) hold({ ...settings.held, agent })
    const outputReference = `dev-session:${runtimeSessionId}`
    const started = now()
    let seenWorking = false
    let checkedRunAt = started
    for (;;) {
      // `stop()` may run while this step waits between reads.
      if (isStopped()) {
        if (!(await stopAgentOf(scope, claim, agent, 'the step was handed back')))
          throw new AgentStillRunning()
        throw new StepFailure('STEP_WORKER_STOPPED')
      }
      if (now() >= claim.leaseExpiresAt - LEASE_MARGIN_MS) {
        // An agent that may still work is one that was lost: no later attempt works beside it.
        if (!(await stopAgentOf(scope, claim, agent, 'the step ran out of time')))
          return {
            outcome: 'failed',
            failureCode: 'STEP_AGENT_DISCONNECTED',
            summary: 'The step ran out of time and its agent could not be stopped.',
            outputReference,
          }
        return {
          outcome: 'failed',
          failureCode: 'STEP_TIMED_OUT',
          summary: 'The agent was still working when the step ran out of time.',
          outputReference,
        }
      }
      if (now() - checkedRunAt >= RUN_CHECK_EVERY_MS) {
        checkedRunAt = now()
        if (await runSettled(workspaceId, claim)) {
          await stopAgentOf(scope, claim, agent, 'the run was cancelled')
          return undefined
        }
      }
      let state: unknown
      try {
        const page = await dev(scope, 'dev.harness.runs', { runtimeSessionId, limit: 20 })
        const items = Array.isArray(page.items) ? page.items.filter(isRecord) : []
        state = items.find((item) => item.id === harnessRunId)?.state
      } catch {
        state = undefined
      }
      if (options.promptUnsent?.(harnessRunId)) {
        // The agent waits for work it was never given: stopped, so a retry works alone.
        if (!(await stopAgentOf(scope, claim, agent, 'the step may not have reached its agent')))
          return {
            outcome: 'failed',
            failureCode: 'STEP_AGENT_DISCONNECTED',
            summary: 'The step may not have reached its agent, which could not be stopped.',
            outputReference,
          }
        return {
          outcome: 'failed',
          failureCode: 'STEP_PROMPT_NOT_SENT',
          summary: 'The agent started, but the step could not be confirmed as sent to it.',
          outputReference,
        }
      }
      if (state === 'working' || state === 'awaiting_approval') seenWorking = true
      if (
        state === 'completed' ||
        (state === 'awaiting_input' && (seenWorking || now() - started >= FIRST_TURN_GRACE_MS))
      ) {
        if (options.turnStopped && !options.turnStopped(harnessRunId))
          await sleep(TURN_END_SETTLE_MS)
        if (options.turnStopped?.(harnessRunId))
          return {
            outcome: 'failed',
            failureCode: 'STEP_AGENT_INTERRUPTED',
            summary: "The agent's turn was stopped before it finished.",
            outputReference,
          }
        const taken =
          claim.output && root ? takeOutput(root, { ...claim, output: claim.output }) : undefined
        const result: StepResult =
          taken && 'failureCode' in taken
            ? {
                outcome: 'failed',
                failureCode: taken.failureCode,
                summary:
                  taken.failureCode === 'STEP_OUTPUT_MISSING'
                    ? "The agent finished its turn without writing the step's output."
                    : 'The output the agent wrote does not match what the step declares.',
                outputReference,
              }
            : {
                outcome: 'succeeded',
                summary: 'The agent finished its turn in a Dev session on this computer.',
                outputReference,
                ...(taken ? { output: taken.output } : {}),
              }
        // Kept before its file goes: an app killed in between would run the finished step again.
        holdResult(result)
        taken?.remove?.()
        return result
      }
      if (state === 'failed' || state === 'cancelled' || state === 'disconnected') {
        // The app quitting ends its agents too: that hands the step back, it does not stop the run.
        if (isStopped()) throw new StepFailure('STEP_WORKER_STOPPED')
        if (state === 'cancelled')
          try {
            await options.lane.cancelRun(workspaceId, claim.runId)
            return undefined
          } catch {
            // The report below still names the stop, and `NO_SECOND_AGENT` keeps a later attempt
            // from starting an agent.
          }
        return {
          outcome: 'failed',
          failureCode: `STEP_AGENT_${state.toUpperCase()}`,
          summary: `The agent's run ended ${state}.`,
          outputReference,
        }
      }
      await sleep(watchEvery)
    }
  }

  /** Keeps (or clears) the attempt this machine holds in the settings file. */
  const hold = (held: Held | undefined) => {
    const { held: _previous, ...rest } = settings
    settings = held ? { ...rest, held } : rest
    try {
      options.settings.save(settings)
    } catch {
      // Best effort: without it a killed app leaves the attempt to its lease, as before.
    }
  }

  /** Keeps how the held attempt ended: what its session does from here on is the person's. */
  const holdResult = (result: StepResult) => {
    if (!settings.held) return
    const { agent: _done, ...held } = settings.held
    hold({ ...held, result })
  }

  /** When a ready host first did not take a lapsed attempt's result. */
  let untakenSince: number | undefined
  /** Whether a result still waits for its host, for a limited time so it never stops later steps. */
  const waitsForHost = () => now() - (untakenSince ??= now()) < LAPSED_RESULT_MS
  /**
   * An attempt held and never reported. One that ended while the host was away is reported as it
   * ended; one the app was killed in is handed back, so the step waits for a worker again. Answers
   * whether the worker may claim now.
   */
  const releaseLeftover = async (workspaceId: string, scope: Scope): Promise<boolean> => {
    const held = settings.held
    if (!held) return true
    // Its agent may have outlived the app: the attempt that follows would work beside it.
    if (held.agent && held.workspaceId === workspaceId) {
      const ended = await stopAgentOf(scope, held, held.agent, 'the app quit during the step')
      // Tried again on the next pass, for as long as the attempt is this machine's.
      if (!ended && held.leaseExpiresAt > now()) return false
      const { agent: _stopped, ...rest } = held
      hold(rest)
    }
    // Another workspace is open: a step that ended there is told when that workspace is back.
    if (held.workspaceId !== workspaceId && held.result && waitsForHost()) return false
    // A lapsed lease, or another workspace's attempt, is the Control Plane's to settle. A step that
    // ended is still told: the host refuses it when it has moved on.
    if ((held.leaseExpiresAt <= now() && !held.result) || held.workspaceId !== workspaceId) {
      untakenSince = undefined
      hold(undefined)
      return true
    }
    try {
      await options.lane.report(workspaceId, {
        runId: held.runId,
        stepId: held.stepId,
        attempt: held.attempt,
        ...(held.result ?? {
          outcome: 'failed',
          failureCode: 'STEP_WORKER_STOPPED',
          summary: 'The app quit while this step ran; the step waits for a worker again.',
        }),
      })
    } catch (error) {
      // The host is not there yet: try again on the next pass. A refusal (the run moved on, was
      // cancelled or settled) means there is nothing left to hand back.
      if (!isHostRefusal(error)) {
        if (held.leaseExpiresAt > now()) return false
        // The attempt is no longer this machine's: it never holds up later steps for good.
        if (waitsForHost()) return false
      }
    }
    untakenSince = undefined
    hold(undefined)
    return true
  }

  /** One pass at a time: stopping a leftover agent can outlast the wait for the next one. */
  let passing = false
  const tick = async (): Promise<void> => {
    if (passing || stopped) return
    passing = true
    try {
      await pass()
    } finally {
      passing = false
    }
  }

  /** One pass: when idle and serving, claim a step and run it to its report. */
  const pass = async (): Promise<void> => {
    const serve = serving()
    if (!serve) return
    if (!(await releaseLeftover(serve.workspaceId, serve.scope))) return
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
    hold({
      workspaceId: serve.workspaceId,
      runId: claim.runId,
      stepId: claim.stepId,
      attempt: claim.attempt,
      leaseExpiresAt: claim.leaseExpiresAt,
    })
    let result: StepResult
    try {
      const settled = await run(serve.workspaceId, serve.scope, serve.worktreeId, claim)
      if (!settled) {
        // The run was cancelled or ended: the host takes no report for it, and nothing is retried.
        hold(undefined)
        current = undefined
        return
      }
      result = settled
      holdResult(result)
      if (result.outcome === 'failed')
        log(
          `run ${claim.runId} step ${claim.stepId} attempt ${claim.attempt} failed: ${result.failureCode ?? 'STEP_FAILED'} (${result.summary})`
        )
    } catch (error) {
      if (error instanceof AgentStillRunning) {
        // Not handed back yet: another attempt would start beside this agent.
        current = undefined
        return
      }
      const code = error instanceof StepFailure ? error.code : 'STEP_WORKER_FAILED'
      const detail =
        error instanceof StepFailure
          ? error.detail
          : error instanceof Error
            ? error.message
            : String(error)
      result = { outcome: 'failed', failureCode: code, summary: 'The step could not start.' }
      if (code !== 'STEP_WORKER_STOPPED')
        log(
          `run ${claim.runId} step ${claim.stepId} attempt ${claim.attempt} could not start: ${code}${detail ? ` (${detail})` : ''}`
        )
    }
    try {
      await options.lane.report(serve.workspaceId, {
        runId: claim.runId,
        stepId: claim.stepId,
        attempt: claim.attempt,
        ...result,
      })
      hold(undefined)
    } catch (error) {
      // The lease lapsed or the run was cancelled meanwhile: the Control Plane already moved on.
      // Only a host that never answered leaves the attempt held, to report on a later pass.
      if (isHostRefusal(error)) hold(undefined)
      else if (settings.held) hold({ ...settings.held, result })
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

  const control: AutomationWorkerControl = {
    async status(workspaceId) {
      const chosen = settings.workspaces[workspaceId]
      return {
        enabled: chosen !== undefined,
        ...(chosen ? { worktreeId: chosen.worktreeId } : {}),
        ...(current ? { current } : {}),
        ...(last ? { last } : {}),
        // Built-in automations start no agent here, and what the brief has to read.
        builtInsContained: true,
        briefSources: await briefSources(workspaceId),
      }
    },
    async configure(workspaceId, input) {
      const workspaces = { ...settings.workspaces }
      if (input.worktreeId === null) delete workspaces[workspaceId]
      else {
        const scope = options.dev.scope()
        if (typeof input.worktreeId !== 'string' || !scope || scope.workspaceId !== workspaceId)
          throw new AutomationRefusal('invalid_request')
        const known = (await checkoutsIn(scope)).some((item) => item.id === input.worktreeId)
        if (!known) throw new AutomationRefusal('invalid_request')
        workspaces[workspaceId] = { worktreeId: input.worktreeId }
      }
      // Saved first: a choice that could not be kept is refused, never served until a restart.
      const next = { ...settings, workspaces }
      options.settings.save(next)
      settings = next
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
