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

/** Mirrors `AgentNotificationChoices` (#439); each switch is optional so an older choice set reads. */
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
 * Text a setup never carries: credentials and tokens, private keys, paths on a machine, and
 * executable code. A match refuses the field; nothing is redacted in place, so nothing half-cleaned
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
  return DISALLOWED.some((pattern) => pattern.test(text))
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
