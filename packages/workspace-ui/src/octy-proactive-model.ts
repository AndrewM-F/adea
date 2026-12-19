/*
 * Octy on its own (adea#446): the morning brief and the check-ins, and what they post.
 *
 * Both are built-in Automations on this machine's agent host (`origin: 'built-in'`), so the
 * Automations panel lists them under Built in and the person turns them on or off like their own.
 * The host keeps one of each per workspace. The brief runs once a morning in the person's time zone
 * (the host's cron is DST-safe) and skips itself when nothing is connected. Check-ins open with the
 * model-free `automations.attention` check (control-plane#220): a quiet one ends with history only
 * and wakes no one; an actionable one wakes Octy for one check-in message and, if it needs one,
 * one suggested task.
 *
 * What a finished run says is posted in Octy's own conversation by the person's client, as an
 * `octy.*` product message keyed by its occurrence, only while the agent's background work is on
 * (`backgroundAdmission`). Nothing here starts work: a suggested task runs only after Accept.
 */
import {
  encodeOctySuggestion,
  octyProactiveKindOf,
  type OctyProactiveRef,
  type OpenedMessage,
} from '@adea-ai/types'

import {
  backgroundAdmission,
  type BackgroundAdmission,
  type BackgroundHoldRead,
  type BackgroundSource,
} from './background-admission'
import type { Automation, AutomationBuiltInKind, AutomationRun, AutomationSpec } from './platform'

export const BUILT_IN_KINDS: readonly AutomationBuiltInKind[] = ['morning-brief', 'check-ins']

/** A finished run older than this is history only: a late window never posts yesterday's news. */
export const DELIVERY_WINDOW_MS = 12 * 60 * 60 * 1000

const BRIEF_PROMPT = [
  "Write the person's morning brief from the apps and services connected to this workspace.",
  'Lead with what needs them today, at most five short items, most important first. Name the',
  'first step you would take for each where there is one. Follow the standing instructions the',
  'person gave about the brief. Leave out anything they asked you to leave out.',
  'If nothing is connected, set connected to false and write nothing else.',
].join(' ')

const CHECK_IN_PROMPT = [
  '{{steps.attention.count}} automation run(s) need the person. The newest:',
  '{{steps.attention.automation}} ({{steps.attention.needs}}).',
  'Look into it and write one short check-in message that says what happened and what the person',
  'should do. Only if it needs a piece of work, suggest one task: a short title, why, and the',
  'first step you would take, plus the source it came from. Do not start that work.',
].join(' ')

/** The built-in automations' definitions, in the person's time zone. */
export function builtInSpec(kind: AutomationBuiltInKind, timeZone: string): AutomationSpec {
  if (kind === 'morning-brief')
    return {
      name: 'Morning brief',
      description: 'What needs you today, once a morning.',
      inputs: [],
      steps: [
        {
          id: 'brief',
          title: 'Write the morning brief',
          kind: 'agent',
          prompt: BRIEF_PROMPT,
          maxAttempts: 2,
          output: {
            fields: [
              { name: 'connected', type: 'boolean', required: true },
              { name: 'brief', type: 'string', required: false },
            ],
          },
          continueIf: 'connected',
        },
      ],
      // Late by more than four hours (the computer was off all morning): no brief that day.
      schedule: { cron: '0 8 * * *', timeZone, overlap: 'skip', expireAfterMinutes: 240 },
      maxConcurrentRuns: 1,
    }
  return {
    name: 'Check-ins',
    description: 'Messages you only when something needs you.',
    inputs: [],
    steps: [
      {
        id: 'attention',
        title: 'Anything that needs you',
        kind: 'check',
        check: { id: 'automations.attention', inputs: {} },
        maxAttempts: 2,
      },
      {
        id: 'check-in',
        title: 'Check in',
        kind: 'agent',
        prompt: CHECK_IN_PROMPT,
        maxAttempts: 1,
        output: {
          fields: [
            { name: 'message', type: 'string', required: true },
            { name: 'suggestionTitle', type: 'string', required: false },
            { name: 'suggestionWhy', type: 'string', required: false },
            { name: 'suggestionFirstStep', type: 'string', required: false },
            { name: 'suggestionSource', type: 'string', required: false },
          ],
        },
      },
    ],
    schedule: { cron: '0 8-20/3 * * *', timeZone, overlap: 'skip', expireAfterMinutes: 90 },
    maxConcurrentRuns: 1,
  }
}

/** The built-in kinds a workspace's automations do not have yet. */
export function missingBuiltIns(automations: readonly Automation[]): AutomationBuiltInKind[] {
  const present = new Set(automations.map((automation) => automation.builtInKind))
  return BUILT_IN_KINDS.filter((kind) => !present.has(kind))
}

/** The unattended source a built-in's output stands for, as the pause rule names it. */
export const builtInSource = (kind: AutomationBuiltInKind): BackgroundSource =>
  kind === 'morning-brief' ? { kind: 'morning_brief' } : { kind: 'check_in' }

/**
 * The calendar day of an instant in a time zone (`YYYY-MM-DD`), read from the zone's own rules so
 * a DST change never moves the brief to another day.
 */
export function localDay(iso: string, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(iso))
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? '00'
  return `${part('year')}-${part('month')}-${part('day')}`
}

/** A short, stable key for a source item (FNV-1a), so the item itself never names the message. */
export function sourceKey(source: string): string {
  let hash = 0x811c9dc5
  for (const character of source.trim().toLowerCase()) {
    hash ^= character.codePointAt(0) ?? 0
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/** One thing a finished run posts in the agent's conversation. */
export type ProactiveDelivery = Readonly<{ ref: OctyProactiveRef; text: string }>

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined

/**
 * What one finished built-in run posts, in order: nothing for a run that did not succeed (a quiet
 * check-in, a brief with nothing connected, a failure); the brief; or one check-in message and at
 * most one suggested task. The keys make each post once per occurrence: the brief per local day,
 * the check-in per run, the suggestion per source item.
 */
export function deliveriesOfRun(
  automation: Pick<Automation, 'builtInKind'>,
  run: AutomationRun,
  timeZone: string
): ProactiveDelivery[] {
  if (run.state !== 'succeeded' || !automation.builtInKind) return []
  if (automation.builtInKind === 'morning-brief') {
    const output = run.steps?.find((step) => step.stepId === 'brief')?.output
    const brief = text(output?.brief)
    if (output?.connected !== true || !brief) return []
    return [
      {
        ref: { kind: 'brief', key: localDay(run.scheduledFor ?? run.createdAt, timeZone) },
        text: brief,
      },
    ]
  }
  const check = run.steps?.find((step) => step.kind === 'check')
  const output = run.steps?.find((step) => step.stepId === 'check-in')?.output
  const message = text(output?.message)
  if (check?.verdict !== 'actionable' || !message) return []
  const deliveries: ProactiveDelivery[] = [
    { ref: { kind: 'check_in', key: run.runId }, text: message },
  ]
  const title = text(output?.suggestionTitle)
  if (title) {
    const why = text(output?.suggestionWhy) ?? ''
    const firstStep = text(output?.suggestionFirstStep)
    deliveries.push({
      ref: { kind: 'suggestion', key: `s-${sourceKey(text(output?.suggestionSource) ?? title)}` },
      text: encodeOctySuggestion({ title, why, ...(firstStep ? { firstStep } : {}) }),
    })
  }
  return deliveries
}

/** Whether a finished run is recent enough to post. */
export function deliverable(run: AutomationRun, now: number): boolean {
  const finished = Date.parse(run.finishedAt ?? run.updatedAt)
  return Number.isFinite(finished) && now - finished <= DELIVERY_WINDOW_MS
}

/**
 * Whether a built-in's output may be posted now. A paused agent posts no brief and no check-in,
 * and an unreadable hold holds them (fail closed), exactly as it holds any unattended start.
 */
export function proactiveAdmission(
  hold: BackgroundHoldRead,
  kind: AutomationBuiltInKind
): BackgroundAdmission {
  return backgroundAdmission(hold, builtInSource(kind))
}

/** Whether a message shows in the transcript: suggestions live in the Tasks list instead. */
export function shownInTranscript(message: Pick<OpenedMessage, 'sender' | 'deleted'>): boolean {
  if (message.sender.kind !== 'system') return true
  const kind = octyProactiveKindOf(message.sender.systemId)
  if (!kind) return true
  return kind !== 'suggestion' && !message.deleted
}
