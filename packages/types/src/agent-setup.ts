/**
 * Agent setup bundle, format version 1 (adea#443): one agent's non-secret configuration as a small,
 * self-contained JSON document a person exports from Customize and imports as an inactive draft.
 *
 * It carries only what the person picked: the agent's name and instructions, a reference to its
 * profile (and, once #437 exposes them, its model, effort and enabled skills, by id), the
 * automations it runs (as definitions, never as an approval or a webhook), and its notification
 * choices. It never carries credentials, tokens, connection grants, environments, machine paths,
 * transcripts, memory, run state, approvals, Tasks, task follow-ups or standing rules: no field
 * here can hold one, and every string is checked for secrets, local paths and executable code on
 * export and again on import.
 *
 * Import is closed: an unknown field, a newer version, a document over the byte budget or a value
 * that looks like a secret refuses the whole bundle, and an issue names the field, never the value.
 * The bundle holds references only; what a reference means is decided again where it is imported
 * (`previewAgentSetup`), under that place's own authority. Pure: no I/O.
 */
import { HARNESS_EFFORT_LABELS } from './harness-launch-options'
import { modelDisplayName } from './model-providers'

import { promptHasHiddenCharacters } from './prompt-link'

export const AGENT_SETUP_FORMAT = 'adea.agent-setup' as const
export const AGENT_SETUP_FORMAT_VERSION = 1 as const
/** The largest bundle read or written, in UTF-8 bytes. */
export const AGENT_SETUP_MAX_BYTES = 64 * 1024
export const AGENT_SETUP_MAX_AUTOMATIONS = 20
export const AGENT_SETUP_MAX_SKILLS = 50
/** A rejected bundle reports at most this many issues. */
export const AGENT_SETUP_MAX_ISSUES = 20

const NAME_MAX = 120
const INSTRUCTIONS_MAX = 500
const DESCRIPTION_MAX = 500
const PROMPT_MAX = 8000
const STEPS_MAX = 20
const FIELDS_MAX = 20

/** The parts a person can include or leave out, on export and again on import. */
export const agentSetupComponents = [
  'instructions',
  'profile',
  'automations',
  'notifications',
] as const
export type AgentSetupComponent = (typeof agentSetupComponents)[number]

/**
 * `AgentNotificationChoices` (#439), and `automationFinding`, which older versions wrote and no
 * longer means anything. Each switch is optional so an older choice set reads.
 */
export const agentSetupNotificationEvents = [
  'needsDecision',
  'readyForReview',
  'finished',
  'automationFinding',
] as const
export type AgentSetupNotifications = Readonly<
  Partial<Record<(typeof agentSetupNotificationEvents)[number], boolean>>
>

/**
 * A profile reference. `id` and `version` are the pin every agent has today; `model`, `effort` and
 * `skills` are the per-agent choices #437 adds, carried as ids and verified again on import.
 */
export type AgentSetupProfile = Readonly<{
  id: string
  version: string
  model?: string
  effort?: string
  skills?: readonly string[]
}>

export type AgentSetupField = Readonly<{
  name: string
  type: 'string' | 'number' | 'boolean'
  required: boolean
  description?: string
}>

/** Mirrors `AutomationStep`: the definition only. */
export type AgentSetupStep = Readonly<{
  id: string
  title: string
  kind: 'agent' | 'approval'
  prompt?: string
  maxAttempts: number
  output?: Readonly<{ fields: readonly AgentSetupField[] }>
  timeout?: Readonly<{ afterMinutes: number; onTimeout: 'fail' | 'reject' }>
  reasonRequiredOn?: readonly 'reject'[]
  continueIf?: string
}>

/**
 * Mirrors `AutomationSpec`. An imported automation is saved without its trust grant, so its
 * schedule cannot start a run until the person turns it on in Automations.
 */
export type AgentSetupAutomation = Readonly<{
  name: string
  description?: string
  inputs: readonly AgentSetupField[]
  steps: readonly AgentSetupStep[]
  schedule?: Readonly<{
    cron: string
    timeZone: string
    overlap: 'skip' | 'queue'
    expireAfterMinutes?: number
  }>
  maxConcurrentRuns: number
}>

export type AgentSetupBundle = Readonly<{
  format: typeof AGENT_SETUP_FORMAT
  formatVersion: typeof AGENT_SETUP_FORMAT_VERSION
  exportedAt: string
  agent: Readonly<{ name: string; instructions?: string }>
  profile?: AgentSetupProfile
  automations?: readonly AgentSetupAutomation[]
  notifications?: AgentSetupNotifications
}>

export type AgentSetupIssueCode =
  | 'too_large'
  | 'not_json'
  | 'not_a_setup'
  | 'unsupported_version'
  | 'unknown_field'
  | 'invalid'
  | 'disallowed_content'

/** Where a bundle failed. `path` names the field (`automations[2].steps[0].prompt`), never its value. */
export type AgentSetupIssue = Readonly<{
  code: AgentSetupIssueCode
  path: string
}>

export type AgentSetupParse =
  | Readonly<{ ok: true; bundle: AgentSetupBundle }>
  | Readonly<{ ok: false; issues: readonly AgentSetupIssue[] }>

// ---- content rules -------------------------------------------------------------------------------

/**
 * Text a setup never carries: credentials and tokens, private keys, paths on a machine,
 * executable code, and the hidden characters a prompt link refuses. A match refuses the field; nothing is redacted in place, so nothing half-cleaned
 * travels.
 */
const DISALLOWED: readonly RegExp[] = [
  // Provider tokens and keys.
  /\b(?:gh[pousr]_|github_pat_|glpat-|xox[abposr]-|sk-(?:ant-|proj-)?)[A-Za-z0-9_-]{8,}/i,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}/,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\./,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{16,}/i,
  /\b(?:api[_-]?key|access[_-]?token|secret|password|passwd)\s*[:=]\s*\S{6,}/i,
  /:\/\/[^\s/:@]+:[^\s/@]+@/,
  // Paths on a machine.
  /file:\/\//i,
  /(?:^|[\s`"'(=])(?:~|\/(?:Users|home|root|private|var|etc|tmp|opt|Volumes|mnt))\/[^\s]/,
  /(?:^|[\s`"'(=])(?:[A-Za-z]:\\|\\\\)[^\s]/,
  // Executable code.
  /(?:^|\n)\s*#!\s*\//,
  /```\s*(?:sh|bash|zsh|fish|shell|console|powershell|pwsh|ps1|cmd|bat|python|py|node|js|javascript|ts|typescript|ruby|perl|applescript)\b/i,
  /\|\s*(?:sudo\s+)?(?:ba|z|fi)?sh\b/,
  /\$\([^)]*\)/,
]

/** Whether text holds something a setup never carries. */
export function agentSetupTextDisallowed(text: string): boolean {
  return (
    promptHasHiddenCharacters(text.replace(/\r\n?/g, '\n')) ||
    DISALLOWED.some((pattern) => pattern.test(text))
  )
}

const encoder = /* @__PURE__ */ new TextEncoder()
export function agentSetupByteLength(text: string): number {
  return encoder.encode(text).byteLength
}

const REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,159}$/
const EFFORT = /^[a-z][a-z0-9_-]{0,31}$/
const STEP_ID = /^[A-Za-z0-9_-]{1,64}$/
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const CRON = /^[0-9A-Za-z*,/?#\- ]{1,128}$/

function knownTimeZone(value: string): boolean {
  if (!value || value.length > 64) return false
  if (value === 'UTC') return true
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone !== ''
  } catch {
    return false
  }
}

// ---- reader --------------------------------------------------------------------------------------

class Reader {
  readonly issues: AgentSetupIssue[] = []
  fail(code: AgentSetupIssueCode, path: string): undefined {
    if (this.issues.length < AGENT_SETUP_MAX_ISSUES) this.issues.push({ code, path })
    return undefined
  }
  /** An object whose keys are all in `allowed`; an extra key is an issue, never a silent drop. */
  object(
    value: unknown,
    path: string,
    allowed: readonly string[]
  ): Record<string, unknown> | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      return this.fail('invalid', path)
    const record = value as Record<string, unknown>
    for (const key of Object.keys(record))
      if (!allowed.includes(key)) this.fail('unknown_field', path ? `${path}.${key}` : key)
    return record
  }
  text(
    value: unknown,
    path: string,
    max: number,
    options: Readonly<{ optional?: boolean; pattern?: RegExp }> = {}
  ): string | undefined {
    if (value === undefined && options.optional) return undefined
    if (typeof value !== 'string') return this.fail('invalid', path)
    const trimmed = value.trim()
    if (!trimmed || trimmed.length > max) return this.fail('invalid', path)
    if (options.pattern && !options.pattern.test(trimmed)) return this.fail('invalid', path)
    if (agentSetupTextDisallowed(trimmed)) return this.fail('disallowed_content', path)
    return trimmed
  }
  integer(value: unknown, path: string, min: number, max: number): number | undefined {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)
      return this.fail('invalid', path)
    return value
  }
  bool(value: unknown, path: string): boolean | undefined {
    if (typeof value !== 'boolean') return this.fail('invalid', path)
    return value
  }
  oneOf<T extends string>(value: unknown, path: string, options: readonly T[]): T | undefined {
    if (typeof value !== 'string' || !(options as readonly string[]).includes(value))
      return this.fail('invalid', path)
    return value as T
  }
  list<T>(
    value: unknown,
    path: string,
    max: number,
    read: (item: unknown, path: string) => T | undefined
  ): T[] | undefined {
    if (!Array.isArray(value) || value.length > max) return this.fail('invalid', path)
    const out: T[] = []
    value.forEach((item, index) => {
      const next = read(item, `${path}[${index}]`)
      if (next !== undefined) out.push(next)
    })
    return out
  }
}

function readField(reader: Reader, value: unknown, path: string): AgentSetupField | undefined {
  const row = reader.object(value, path, ['name', 'type', 'required', 'description'])
  if (!row) return undefined
  const name = reader.text(row.name, `${path}.name`, 64, {
    pattern: FIELD_NAME,
  })
  const type = reader.oneOf(row.type, `${path}.type`, ['string', 'number', 'boolean'] as const)
  const required = reader.bool(row.required, `${path}.required`)
  const description = reader.text(row.description, `${path}.description`, DESCRIPTION_MAX, {
    optional: true,
  })
  if (name === undefined || type === undefined || required === undefined) return undefined
  return { name, type, required, ...(description ? { description } : {}) }
}

function readStep(reader: Reader, value: unknown, path: string): AgentSetupStep | undefined {
  const row = reader.object(value, path, [
    'id',
    'title',
    'kind',
    'prompt',
    'maxAttempts',
    'output',
    'timeout',
    'reasonRequiredOn',
    'continueIf',
  ])
  if (!row) return undefined
  const id = reader.text(row.id, `${path}.id`, 64, { pattern: STEP_ID })
  const title = reader.text(row.title, `${path}.title`, NAME_MAX)
  const kind = reader.oneOf(row.kind, `${path}.kind`, ['agent', 'approval'] as const)
  const prompt = reader.text(row.prompt, `${path}.prompt`, PROMPT_MAX, {
    optional: true,
  })
  const maxAttempts = reader.integer(row.maxAttempts, `${path}.maxAttempts`, 1, 10)
  let output: AgentSetupStep['output']
  if (row.output !== undefined) {
    const shape = reader.object(row.output, `${path}.output`, ['fields'])
    const fields = shape
      ? reader.list(shape.fields, `${path}.output.fields`, FIELDS_MAX, (item, at) =>
          readField(reader, item, at)
        )
      : undefined
    if (fields) output = { fields }
  }
  let timeout: AgentSetupStep['timeout']
  if (row.timeout !== undefined) {
    const shape = reader.object(row.timeout, `${path}.timeout`, ['afterMinutes', 'onTimeout'])
    const afterMinutes = shape
      ? reader.integer(shape.afterMinutes, `${path}.timeout.afterMinutes`, 1, 43_200)
      : undefined
    const onTimeout = shape
      ? reader.oneOf(shape.onTimeout, `${path}.timeout.onTimeout`, ['fail', 'reject'] as const)
      : undefined
    if (afterMinutes !== undefined && onTimeout !== undefined) timeout = { afterMinutes, onTimeout }
  }
  let reasonRequiredOn: AgentSetupStep['reasonRequiredOn']
  if (row.reasonRequiredOn !== undefined)
    reasonRequiredOn = reader.list(
      row.reasonRequiredOn,
      `${path}.reasonRequiredOn`,
      1,
      (item, at) => reader.oneOf(item, at, ['reject'] as const)
    )
  const continueIf = reader.text(row.continueIf, `${path}.continueIf`, 64, {
    optional: true,
    pattern: FIELD_NAME,
  })
  if (!id || !title || !kind || maxAttempts === undefined) return undefined
  return {
    id,
    title,
    kind,
    ...(prompt ? { prompt } : {}),
    maxAttempts,
    ...(output ? { output } : {}),
    ...(timeout ? { timeout } : {}),
    ...(reasonRequiredOn ? { reasonRequiredOn } : {}),
    ...(continueIf ? { continueIf } : {}),
  }
}

function readAutomation(
  reader: Reader,
  value: unknown,
  path: string
): AgentSetupAutomation | undefined {
  const row = reader.object(value, path, [
    'name',
    'description',
    'inputs',
    'steps',
    'schedule',
    'maxConcurrentRuns',
  ])
  if (!row) return undefined
  const name = reader.text(row.name, `${path}.name`, NAME_MAX)
  const description = reader.text(row.description, `${path}.description`, DESCRIPTION_MAX, {
    optional: true,
  })
  const inputs = reader.list(row.inputs, `${path}.inputs`, FIELDS_MAX, (item, at) =>
    readField(reader, item, at)
  )
  const steps = reader.list(row.steps, `${path}.steps`, STEPS_MAX, (item, at) =>
    readStep(reader, item, at)
  )
  if (steps && !steps.length) reader.fail('invalid', `${path}.steps`)
  let schedule: AgentSetupAutomation['schedule']
  if (row.schedule !== undefined) {
    const at = `${path}.schedule`
    const shape = reader.object(row.schedule, at, [
      'cron',
      'timeZone',
      'overlap',
      'expireAfterMinutes',
    ])
    if (shape) {
      const cron = reader.text(shape.cron, `${at}.cron`, 128, {
        pattern: CRON,
      })
      const timeZone =
        typeof shape.timeZone === 'string' && knownTimeZone(shape.timeZone)
          ? shape.timeZone
          : reader.fail('invalid', `${at}.timeZone`)
      const overlap = reader.oneOf(shape.overlap, `${at}.overlap`, ['skip', 'queue'] as const)
      const expireAfterMinutes =
        shape.expireAfterMinutes === undefined
          ? undefined
          : reader.integer(shape.expireAfterMinutes, `${at}.expireAfterMinutes`, 1, 10_080)
      if (cron && timeZone && overlap)
        schedule = {
          cron,
          timeZone,
          overlap,
          ...(expireAfterMinutes !== undefined ? { expireAfterMinutes } : {}),
        }
    }
  }
  const maxConcurrentRuns = reader.integer(
    row.maxConcurrentRuns,
    `${path}.maxConcurrentRuns`,
    1,
    10
  )
  if (!name || !inputs || !steps?.length || maxConcurrentRuns === undefined) return undefined
  return {
    name,
    ...(description ? { description } : {}),
    inputs,
    steps,
    ...(schedule ? { schedule } : {}),
    maxConcurrentRuns,
  }
}

function readProfile(reader: Reader, value: unknown): AgentSetupProfile | undefined {
  const row = reader.object(value, 'profile', ['id', 'version', 'model', 'effort', 'skills'])
  if (!row) return undefined
  const id = reader.text(row.id, 'profile.id', 160, { pattern: REFERENCE })
  const version = reader.text(row.version, 'profile.version', 160, {
    pattern: REFERENCE,
  })
  const model = reader.text(row.model, 'profile.model', 160, {
    optional: true,
    pattern: REFERENCE,
  })
  const effort = reader.text(row.effort, 'profile.effort', 32, {
    optional: true,
    pattern: EFFORT,
  })
  const skills =
    row.skills === undefined
      ? undefined
      : reader.list(row.skills, 'profile.skills', AGENT_SETUP_MAX_SKILLS, (item, at) =>
          reader.text(item, at, 160, { pattern: REFERENCE })
        )
  if (!id || !version) return undefined
  return {
    id,
    version,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(skills ? { skills: [...new Set(skills)] } : {}),
  }
}

function readNotifications(reader: Reader, value: unknown): AgentSetupNotifications | undefined {
  const row = reader.object(value, 'notifications', agentSetupNotificationEvents)
  if (!row) return undefined
  const out: Partial<Record<(typeof agentSetupNotificationEvents)[number], boolean>> = {}
  for (const key of agentSetupNotificationEvents) {
    if (row[key] === undefined) continue
    const next = reader.bool(row[key], `notifications.${key}`)
    if (next !== undefined) out[key] = next
  }
  return out
}

/** Validates an already-parsed value as a version 1 bundle. */
export function readAgentSetup(value: unknown): AgentSetupParse {
  const reader = new Reader()
  const row = reader.object(value, '', [
    'format',
    'formatVersion',
    'exportedAt',
    'agent',
    'profile',
    'automations',
    'notifications',
  ])
  if (!row) return { ok: false, issues: [{ code: 'not_a_setup', path: '' }] }
  if (row.format !== AGENT_SETUP_FORMAT)
    return { ok: false, issues: [{ code: 'not_a_setup', path: 'format' }] }
  if (row.formatVersion !== AGENT_SETUP_FORMAT_VERSION)
    return {
      ok: false,
      issues: [{ code: 'unsupported_version', path: 'formatVersion' }],
    }
  const exportedAt =
    typeof row.exportedAt === 'string' &&
    row.exportedAt.length <= 40 &&
    !Number.isNaN(Date.parse(row.exportedAt))
      ? row.exportedAt
      : reader.fail('invalid', 'exportedAt')
  const agentRow = reader.object(row.agent, 'agent', ['name', 'instructions'])
  const name = agentRow ? reader.text(agentRow.name, 'agent.name', NAME_MAX) : undefined
  const instructions = agentRow
    ? reader.text(agentRow.instructions, 'agent.instructions', INSTRUCTIONS_MAX, {
        optional: true,
      })
    : undefined
  const profile = row.profile === undefined ? undefined : readProfile(reader, row.profile)
  const automations =
    row.automations === undefined
      ? undefined
      : reader.list(row.automations, 'automations', AGENT_SETUP_MAX_AUTOMATIONS, (item, at) =>
          readAutomation(reader, item, at)
        )
  const notifications =
    row.notifications === undefined ? undefined : readNotifications(reader, row.notifications)
  if (reader.issues.length || !exportedAt || !name) return { ok: false, issues: reader.issues }
  return {
    ok: true,
    bundle: Object.freeze({
      format: AGENT_SETUP_FORMAT,
      formatVersion: AGENT_SETUP_FORMAT_VERSION,
      exportedAt,
      agent: { name, ...(instructions ? { instructions } : {}) },
      ...(profile ? { profile } : {}),
      ...(automations ? { automations } : {}),
      ...(notifications ? { notifications } : {}),
    }),
  }
}

/** Reads one selected file's text: the byte budget first, then JSON, then the closed schema. */
export function parseAgentSetup(text: string): AgentSetupParse {
  // A string longer than the budget in UTF-16 units is over it in UTF-8 bytes too.
  if (text.length > AGENT_SETUP_MAX_BYTES || agentSetupByteLength(text) > AGENT_SETUP_MAX_BYTES)
    return { ok: false, issues: [{ code: 'too_large', path: '' }] }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return { ok: false, issues: [{ code: 'not_json', path: '' }] }
  }
  return readAgentSetup(value)
}

// ---- export --------------------------------------------------------------------------------------

/**
 * What an export may read. Every field is plain configuration; a caller passes nothing else. The
 * profile's `model`, `effort` and `skills` come from #437's per-agent profile once it exists.
 */
export type AgentSetupSource = Readonly<{
  name: string
  instructions?: string | null
  profile?: AgentSetupProfile
  automations?: readonly AgentSetupAutomation[]
  notifications?: AgentSetupNotifications
}>

export type AgentSetupExport =
  | Readonly<{
      ok: true
      bundle: AgentSetupBundle
      text: string
      /** Parts the person picked that were left out, and why. */
      withheld: readonly AgentSetupComponent[]
    }>
  | Readonly<{ ok: false; reason: 'too_large' | 'invalid' }>

/**
 * Builds a bundle of the parts the person picked. Each part is validated by the same reader an
 * import uses; a part that would not pass (it looks like it holds a secret, a path or code) is
 * withheld whole and reported, so an export never writes what an import would refuse.
 */
export function exportAgentSetup(
  source: AgentSetupSource,
  include: ReadonlySet<AgentSetupComponent>,
  now: Date = new Date()
): AgentSetupExport {
  const withheld: AgentSetupComponent[] = []
  const base = {
    format: AGENT_SETUP_FORMAT,
    formatVersion: AGENT_SETUP_FORMAT_VERSION,
    exportedAt: now.toISOString(),
    agent: { name: source.name.trim() },
  }
  if (!readAgentSetup(base).ok) return { ok: false, reason: 'invalid' }
  const parts: Record<string, unknown> = {}
  const tryPart = (component: AgentSetupComponent, apply: () => void, undo: () => void) => {
    apply()
    if (!readAgentSetup({ ...base, ...parts, agent: agentPart() }).ok) {
      undo()
      withheld.push(component)
    }
  }
  let instructions: string | undefined
  const agentPart = () => ({
    ...base.agent,
    ...(instructions ? { instructions } : {}),
  })
  const trimmedInstructions = source.instructions?.trim()
  if (include.has('instructions') && trimmedInstructions)
    tryPart(
      'instructions',
      () => (instructions = trimmedInstructions),
      () => (instructions = undefined)
    )
  if (include.has('profile') && source.profile) {
    const profile = source.profile
    tryPart(
      'profile',
      () =>
        (parts.profile = {
          id: profile.id,
          version: profile.version,
          ...(profile.model ? { model: profile.model } : {}),
          ...(profile.effort ? { effort: profile.effort } : {}),
          ...(profile.skills?.length ? { skills: [...profile.skills] } : {}),
        }),
      () => delete parts.profile
    )
  }
  if (include.has('automations') && source.automations?.length)
    tryPart(
      'automations',
      () => (parts.automations = source.automations!.map(automationDefinition)),
      () => delete parts.automations
    )
  if (include.has('notifications') && source.notifications)
    tryPart(
      'notifications',
      () => (parts.notifications = notificationChoices(source.notifications!)),
      () => delete parts.notifications
    )
  const read = readAgentSetup({ ...base, agent: agentPart(), ...parts })
  if (!read.ok) return { ok: false, reason: 'invalid' }
  const text = `${JSON.stringify(read.bundle, null, 2)}\n`
  if (agentSetupByteLength(text) > AGENT_SETUP_MAX_BYTES) return { ok: false, reason: 'too_large' }
  return { ok: true, bundle: read.bundle, text, withheld }
}

/** Copies one declared field, and only its known keys. */
function copyField(input: AgentSetupField): AgentSetupField {
  return {
    name: input.name,
    type: input.type,
    required: input.required,
    ...(input.description ? { description: input.description } : {}),
  }
}

/** Copies an automation's definition field by field: an id, approval or webhook never rides along. */
function automationDefinition(spec: AgentSetupAutomation): AgentSetupAutomation {
  return {
    name: spec.name,
    ...(spec.description ? { description: spec.description } : {}),
    inputs: spec.inputs.map(copyField),
    steps: spec.steps.map((step) => ({
      id: step.id,
      title: step.title,
      kind: step.kind,
      ...(step.prompt ? { prompt: step.prompt } : {}),
      maxAttempts: step.maxAttempts,
      ...(step.output ? { output: { fields: step.output.fields.map(copyField) } } : {}),
      ...(step.timeout
        ? {
            timeout: {
              afterMinutes: step.timeout.afterMinutes,
              onTimeout: step.timeout.onTimeout,
            },
          }
        : {}),
      ...(step.reasonRequiredOn?.length ? { reasonRequiredOn: ['reject' as const] } : {}),
      ...(step.continueIf ? { continueIf: step.continueIf } : {}),
    })),
    ...(spec.schedule
      ? {
          schedule: {
            cron: spec.schedule.cron,
            timeZone: spec.schedule.timeZone,
            overlap: spec.schedule.overlap,
            ...(spec.schedule.expireAfterMinutes !== undefined
              ? { expireAfterMinutes: spec.schedule.expireAfterMinutes }
              : {}),
          },
        }
      : {}),
    maxConcurrentRuns: spec.maxConcurrentRuns,
  }
}

function notificationChoices(value: AgentSetupNotifications): AgentSetupNotifications {
  const out: Partial<Record<(typeof agentSetupNotificationEvents)[number], boolean>> = {}
  for (const key of agentSetupNotificationEvents)
    if (typeof value[key] === 'boolean') out[key] = value[key]
  return out
}

// ---- preview -------------------------------------------------------------------------------------

/**
 * What the importing place offers, read under its own authority. A list left out is unknown here,
 * so every reference to it needs setup; nothing is assumed to exist.
 */
export type AgentSetupContext = Readonly<{
  /** Profiles this workspace approves, by pin. */
  profiles: readonly Readonly<{
    profileId: string
    profileVersion: string
    label: string
  }>[]
  /** The profile a draft uses when the exported one is not available here. */
  fallbackProfile: Readonly<{
    profileId: string
    profileVersion: string
    label: string
  }>
  /** Model ids this workspace can use; undefined where it is not readable here yet. */
  models?: readonly string[]
  /** Skill ids approved here; undefined where it is not readable here yet. */
  skills?: readonly string[]
  /** Whether this place can save automations (as definitions that are off). */
  automations: boolean
  /** Whether this place keeps per-agent notification choices. */
  notifications: boolean
}>

export type AgentSetupItemStatus = 'comes_over' | 'needs_setup' | 'cannot_run'

export type AgentSetupItem = Readonly<{
  component: AgentSetupComponent | 'name'
  status: AgentSetupItemStatus
  label: string
  detail: string
}>

export type AgentSetupPreview = Readonly<{
  items: readonly AgentSetupItem[]
  /** The parts this bundle has, in order; a person may leave any of them out. */
  components: readonly AgentSetupComponent[]
}>

/** An effort level as people read it; a level outside the harness catalog reads as itself. */
const effortName = (effort: string): string =>
  (HARNESS_EFFORT_LABELS as Readonly<Record<string, string>>)[effort] ??
  effort.charAt(0).toUpperCase() + effort.slice(1)

/** Reads a bundle against the importing place. Builds nothing and changes nothing. */
export function previewAgentSetup(
  bundle: AgentSetupBundle,
  context: AgentSetupContext
): AgentSetupPreview {
  const items: AgentSetupItem[] = [
    {
      component: 'name',
      status: 'comes_over',
      label: bundle.agent.name,
      detail: 'Arrives as a draft. It stays off until you enable it.',
    },
  ]
  const components: AgentSetupComponent[] = []
  if (bundle.agent.instructions) {
    components.push('instructions')
    items.push({
      component: 'instructions',
      status: 'comes_over',
      label: 'Instructions',
      detail: bundle.agent.instructions,
    })
  }
  if (bundle.profile) {
    components.push('profile')
    const profile = bundle.profile
    const match = context.profiles.find(
      (option) => option.profileId === profile.id && option.profileVersion === profile.version
    )
    items.push(
      match
        ? {
            component: 'profile',
            status: 'comes_over',
            label: 'Profile',
            detail: match.label,
          }
        : {
            component: 'profile',
            status: 'needs_setup',
            label: 'Profile',
            detail: `Not available here. Uses ${context.fallbackProfile.label} until you choose one.`,
          }
    )
    if (profile.model)
      items.push(
        context.models?.includes(profile.model)
          ? {
              component: 'profile',
              status: 'comes_over',
              label: 'Model',
              detail: modelDisplayName(profile.model),
            }
          : {
              component: 'profile',
              status: 'needs_setup',
              label: 'Model',
              detail: `Choose a model. ${modelDisplayName(profile.model)} isn’t confirmed here.`,
            }
      )
    if (profile.effort)
      items.push({
        component: 'profile',
        status: context.models ? 'comes_over' : 'needs_setup',
        label: 'Effort',
        detail: context.models ? effortName(profile.effort) : 'Choose the effort with the model.',
      })
    for (const skill of profile.skills ?? [])
      items.push(
        context.skills?.includes(skill)
          ? {
              component: 'profile',
              status: 'comes_over',
              label: 'Skill',
              detail: skill,
            }
          : {
              component: 'profile',
              status: 'needs_setup',
              label: 'Skill',
              detail: `${skill} isn’t approved here. Turn on a skill in Customize.`,
            }
      )
  }
  if (bundle.automations?.length) {
    components.push('automations')
    for (const automation of bundle.automations)
      items.push(
        context.automations
          ? {
              component: 'automations',
              status: 'needs_setup',
              label: automation.name,
              detail: automation.schedule
                ? 'Arrives off. Check its schedule, then turn it on in Automations.'
                : 'Arrives off. Turn it on in Automations.',
            }
          : {
              component: 'automations',
              status: 'cannot_run',
              label: automation.name,
              detail: 'Automations don’t run here.',
            }
      )
  }
  if (bundle.notifications && Object.keys(bundle.notifications).length) {
    components.push('notifications')
    items.push(
      context.notifications
        ? {
            component: 'notifications',
            status: 'comes_over',
            label: 'Notifications',
            detail: 'Your notification choices for this agent.',
          }
        : {
            component: 'notifications',
            status: 'cannot_run',
            label: 'Notifications',
            detail: 'Per-agent notifications aren’t kept here.',
          }
    )
  }
  return { items, components }
}

/** What an import creates from the parts the person kept. */
export type AgentSetupPlan = Readonly<{
  name: string
  roleSummary: string | null
  profile: Readonly<{ profileId: string; profileVersion: string }>
  /** Saved without a trust grant: none runs until the person turns it on. */
  automations: readonly AgentSetupAutomation[]
  notifications?: AgentSetupNotifications
}>

export function planAgentSetupImport(
  bundle: AgentSetupBundle,
  keep: ReadonlySet<AgentSetupComponent>,
  context: AgentSetupContext
): AgentSetupPlan {
  const profile = bundle.profile
  const match =
    keep.has('profile') && profile
      ? context.profiles.find(
          (option) => option.profileId === profile.id && option.profileVersion === profile.version
        )
      : undefined
  const pin = match ?? context.fallbackProfile
  return {
    name: bundle.agent.name,
    roleSummary: keep.has('instructions') ? (bundle.agent.instructions ?? null) : null,
    profile: { profileId: pin.profileId, profileVersion: pin.profileVersion },
    automations:
      keep.has('automations') && context.automations
        ? (bundle.automations ?? []).map(automationDefinition)
        : [],
    ...(keep.has('notifications') && context.notifications && bundle.notifications
      ? { notifications: notificationChoices(bundle.notifications) }
      : {}),
  }
}

/** A short file name for a bundle: the agent's name in lowercase words. */
export function agentSetupFileName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return `${slug || 'agent'}-setup.json`
}
