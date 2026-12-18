// Provider-neutral, bounded context handoff (adea#399): what a new agent session is told about an
// earlier one when the target cannot reopen that conversation natively (another harness, a fork at
// an earlier turn). It is composed only from the chat's own projected transcript, which is already
// display-redacted and drops credential-classified events, never from the harness's native
// transcript, its hidden reasoning or its internal state. Tool output and reasoning are counted
// as left out, never copied. The person's new prompt is carried exactly as typed.
//
// The composition is pure: the dialog previews exactly the text the launch sends.
import { redactDisplay, type ChatTranscriptItem } from '../presentation'
import type { ChatResult } from './results'
import type { ChatTurn, ChatTurnEntry } from './turns'

/** `dev.session.launchHarness` takes an `initialPrompt` of at most 64 KiB. */
export const HANDOFF_HOST_PROMPT_BYTES = 65_536
/** The handoff never takes the whole launch prompt: the target needs room for its own work. */
export const HANDOFF_MAX_CHARS = 48_000
export const HANDOFF_MIN_CHARS = 4_000
/** Used when the target's context window is not known. */
export const HANDOFF_DEFAULT_CHARS = 24_000
/** A rough, conservative characters-per-token figure for sizing against a context window. */
const CHARS_PER_TOKEN = 3
/** The share of the target's context window the handoff may take. */
const CONTEXT_SHARE = 0.2

const OBJECTIVE_CHARS = 4_000
const CONSTRAINT_CHARS = 2_000
const CONSTRAINT_TURNS = 3
const TURN_USER_CHARS = 1_500
const TURN_ASSISTANT_CHARS = 3_000
const PLAN_ITEMS = 20
const FILE_PATHS = 50

/** The character budget for a handoff into a target whose context window is `contextTokens`. */
export function handoffBudget(contextTokens?: number): number {
  if (contextTokens === undefined || !Number.isFinite(contextTokens) || contextTokens <= 0)
    return HANDOFF_DEFAULT_CHARS
  const chars = Math.floor(contextTokens * CHARS_PER_TOKEN * CONTEXT_SHARE)
  return Math.min(HANDOFF_MAX_CHARS, Math.max(HANDOFF_MIN_CHARS, chars))
}

export type HandoffParty = Readonly<{
  /** The harness's display name, e.g. `Claude Code`. */
  harness: string
  modelId?: string
}>

export type PortableHandoffInput = Readonly<{
  mode: 'switch' | 'fork'
  source: HandoffParty & Readonly<{ title: string }>
  target: HandoffParty
  /** The source's turns, oldest first, as the chat projected them. */
  turns: readonly ChatTurn[]
  /** Fork: the prompt event id of the last turn carried over. Later turns are left out. */
  throughTurnId?: string
  /** Typed by the person; carried exactly. Empty asks the target to report where work stands. */
  newPrompt: string
  /** The transcript window holds the whole conversation; false names unloaded history as omitted. */
  historyComplete: boolean
  /** Character budget for everything but the new prompt; see `handoffBudget`. */
  budgetChars?: number
}>

export type HandoffOmissionKind =
  | 'earlier_turns'
  | 'later_turns'
  | 'unloaded_history'
  | 'reasoning'
  | 'tool_output'
  | 'truncated_text'

export type HandoffOmission = Readonly<{ kind: HandoffOmissionKind; count: number; label: string }>

export type HandoffSectionKind = 'objective' | 'constraints' | 'results' | 'files' | 'recent'

export type HandoffSection = Readonly<{ kind: HandoffSectionKind; title: string; text: string }>

export type PortableHandoff =
  | Readonly<{
      ok: true
      prompt: string
      /** UTF-8 bytes of `prompt`. */
      bytes: number
      sections: readonly HandoffSection[]
      /** How many of the considered turns appear in full or in part. */
      includedTurns: number
      consideredTurns: number
      omitted: readonly HandoffOmission[]
      /** The new prompt exactly as it is sent. */
      request: string
    }>
  | Readonly<{
      ok: false
      reason: 'fork_turn_not_found' | 'nothing_to_hand_off' | 'prompt_too_long'
      message: string
    }>

/** What the target is asked when the person types nothing. It never starts changing files. */
export const HANDOFF_DEFAULT_REQUEST =
  'Read the context above and check the working tree, then reply with a short summary of where the work stands. Do not change files until you are asked to.'

export const HANDOFF_BEGIN = '[ADEA context handoff]'
export const HANDOFF_END = '[End of ADEA context handoff]'

const utf8 = new TextEncoder()
const byteLength = (text: string) => utf8.encode(text).byteLength

function clip(text: string, limit: number): { text: string; cut: boolean } {
  const trimmed = text.trim()
  // Redact again on the way out: the projection already redacted for display, and this text leaves
  // the app for another provider.
  const safe = redactDisplay(trimmed, limit, { layout: true })
  return safe.truncated || trimmed.length > limit
    ? { text: `${safe.text.slice(0, Math.max(0, limit - 1)).trimEnd()}…`, cut: true }
    : { text: safe.text, cut: false }
}

const userText = (item: ChatTranscriptItem | undefined): string | undefined => {
  const text = item?.body ?? item?.text
  return text && text.trim() !== '' ? text : undefined
}

function assistantText(entries: readonly ChatTurnEntry[]): string | undefined {
  // The final prose of the turn: the last message or streamed text, else what the turn's result
  // said. A result often carries only the harness's stop reason (`end_turn`), as a message's
  // `summary` or as a block of its own: that is never the reply (adea#399).
  const texts = entries.filter(
    (entry): entry is Extract<ChatTurnEntry, { type: 'text' }> =>
      entry.type === 'text' && !entry.failed && entry.text.trim() !== ''
  )
  const reply = texts.filter((entry) => entry.source !== 'result').at(-1)
  if (reply) return reply.text
  const result = texts.at(-1)?.text
  return result !== undefined && !STOP_REASON.test(result.trim()) ? result : undefined
}

/** A harness's stop reason (`end_turn`, `max_tokens`, `refusal`): one lower-case word. */
const STOP_REASON = /^[a-z]+(?:_[a-z]+)*$/

const describe = (party: HandoffParty) =>
  party.modelId ? `${party.harness} · ${party.modelId}` : party.harness

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`

type ResultFacts = Readonly<{
  plan?: Extract<ChatResult, { type: 'plan' }>
  tests?: Extract<ChatResult, { type: 'test_run' }>
  files: ReadonlyMap<string, string>
}>

function resultFacts(turns: readonly ChatTurn[]): ResultFacts {
  let plan: ResultFacts['plan']
  let tests: ResultFacts['tests']
  const files = new Map<string, string>()
  for (const turn of turns)
    for (const entry of turn.entries) {
      if (entry.type !== 'result') continue
      const result = entry.result
      if (result.type === 'plan') plan = result
      else if (result.type === 'test_run') tests = result
      else if (result.type === 'files')
        for (const file of result.files) {
          files.delete(file.path)
          files.set(file.path, file.change)
        }
    }
  return { ...(plan ? { plan } : {}), ...(tests ? { tests } : {}), files }
}

function resultsText(facts: ResultFacts): string | undefined {
  const lines: string[] = []
  if (facts.plan) {
    const plan = facts.plan
    lines.push(`Plan${plan.title ? `: ${clip(plan.title, 200).text}` : ''} (${plan.status})`)
    for (const item of plan.items.slice(0, PLAN_ITEMS))
      lines.push(`- [${item.status}] ${clip(item.title, 300).text}`)
    if (plan.items.length > PLAN_ITEMS)
      lines.push(`- ${plan.items.length - PLAN_ITEMS} more plan items not included`)
  }
  if (facts.tests) {
    const summary = facts.tests.summary
    const counts = summary
      ? [
          summary.passed !== undefined ? `${summary.passed} passed` : undefined,
          summary.failed !== undefined ? `${summary.failed} failed` : undefined,
          summary.skipped !== undefined ? `${summary.skipped} skipped` : undefined,
        ].filter(Boolean)
      : []
    lines.push(
      `Latest test run: ${facts.tests.status}${counts.length > 0 ? ` (${counts.join(', ')})` : ''}`
    )
  }
  return lines.length > 0 ? lines.join('\n') : undefined
}

function filesText(facts: ResultFacts): string | undefined {
  if (facts.files.size === 0) return undefined
  const entries = [...facts.files].toReversed()
  const lines = entries
    .slice(0, FILE_PATHS)
    .map(([path, change]) => `- ${clip(path, 300).text} (${change})`)
  if (entries.length > FILE_PATHS)
    lines.push(`- ${entries.length - FILE_PATHS} more changed files not listed`)
  return lines.join('\n')
}

/**
 * Composes the bounded handoff prompt. Sections are chosen by priority (the initial objective, the
 * latest user constraints, plan and results, changed files, then the newest turns) until the budget
 * is spent, and drawn in reading order. Everything left out is named in the prompt itself and in
 * `omitted`, so the provenance the person sees and the target reads agree.
 */
export function composePortableHandoff(input: PortableHandoffInput): PortableHandoff {
  const budget = input.budgetChars ?? HANDOFF_DEFAULT_CHARS
  const all = input.turns
  let considered = all
  if (input.throughTurnId !== undefined) {
    const index = all.findIndex(
      (turn) => turn.id === input.throughTurnId || turn.user?.id === input.throughTurnId
    )
    if (index < 0)
      return {
        ok: false,
        reason: 'fork_turn_not_found',
        message: 'That turn is no longer in this conversation’s loaded history.',
      }
    considered = all.slice(0, index + 1)
  }
  const prompted = considered.filter((turn) => userText(turn.user) !== undefined)
  if (
    prompted.length === 0 &&
    assistantText(considered.flatMap((turn) => turn.entries)) === undefined
  )
    return {
      ok: false,
      reason: 'nothing_to_hand_off',
      message: 'This conversation has no turns to hand off yet.',
    }

  const request = input.newPrompt.trim() === '' ? HANDOFF_DEFAULT_REQUEST : input.newPrompt
  let truncatedTexts = 0
  const take = (text: string, limit: number) => {
    const clipped = clip(text, limit)
    if (clipped.cut) truncatedTexts += 1
    return clipped.text
  }

  let remaining = budget
  const chosen = new Map<HandoffSectionKind, string>()
  const fits = (kind: HandoffSectionKind, text: string | undefined): boolean => {
    if (text === undefined || text === '') return false
    const cost = text.length + 32
    if (cost > remaining) return false
    remaining -= cost
    chosen.set(kind, text)
    return true
  }

  const included = new Set<string>()
  const first = prompted[0]
  const objective = first ? take(userText(first.user)!, OBJECTIVE_CHARS) : undefined
  if (first && fits('objective', objective)) included.add(first.id)

  const constraintTurns = prompted.slice(1).slice(-CONSTRAINT_TURNS)
  if (constraintTurns.length > 0) {
    // Newest first matters most; keep as many as fit, drawn oldest first.
    const lines: string[] = []
    for (const turn of constraintTurns.toReversed()) {
      const line = `- ${take(userText(turn.user)!, CONSTRAINT_CHARS).replace(/\n/g, '\n  ')}`
      if (line.length + 1 > remaining - 32) break
      lines.unshift(line)
      remaining -= line.length + 1
      included.add(turn.id)
    }
    if (lines.length > 0) chosen.set('constraints', lines.join('\n'))
  }

  const facts = resultFacts(considered)
  fits('results', resultsText(facts))
  fits('files', filesText(facts))

  // The newest turns, as many as the rest of the budget allows.
  const recent: string[] = []
  for (let index = considered.length - 1; index >= 0; index -= 1) {
    const turn = considered[index]!
    const asked = userText(turn.user)
    const answered = assistantText(turn.entries)
    if (asked === undefined && answered === undefined) continue
    const block = [
      `### Turn ${index + 1}`,
      ...(asked !== undefined ? [`User: ${take(asked, TURN_USER_CHARS)}`] : []),
      ...(answered !== undefined ? [`Assistant: ${take(answered, TURN_ASSISTANT_CHARS)}`] : []),
    ].join('\n')
    if (block.length + 2 > remaining - 32) break
    remaining -= block.length + 2
    recent.unshift(block)
    included.add(turn.id)
  }
  if (recent.length > 0) chosen.set('recent', recent.join('\n\n'))

  const turnsWithContent = considered.filter(
    (turn) => userText(turn.user) !== undefined || assistantText(turn.entries) !== undefined
  )
  const omitted: HandoffOmission[] = []
  const notIncluded = turnsWithContent.filter((turn) => !included.has(turn.id)).length
  if (notIncluded > 0)
    omitted.push({
      kind: 'earlier_turns',
      count: notIncluded,
      label: `${plural(notIncluded, 'earlier turn', 'earlier turns')} did not fit the budget`,
    })
  const later = all.length - considered.length
  if (later > 0)
    omitted.push({
      kind: 'later_turns',
      count: later,
      label: `${plural(later, 'turn', 'turns')} after the fork point`,
    })
  if (!input.historyComplete)
    omitted.push({
      kind: 'unloaded_history',
      count: 1,
      label: 'Older history that was not loaded in this window',
    })
  const reasoning = considered.reduce(
    (count, turn) =>
      count +
      turn.entries.filter((entry) => entry.type === 'reasoning' || entry.type === 'method').length,
    0
  )
  if (reasoning > 0)
    omitted.push({
      kind: 'reasoning',
      count: reasoning,
      label: `${plural(reasoning, 'reasoning summary', 'reasoning summaries')} (never handed off)`,
    })
  const calls = considered.reduce(
    (count, turn) => count + turn.entries.filter((entry) => entry.type === 'call').length,
    0
  )
  if (calls > 0)
    omitted.push({
      kind: 'tool_output',
      count: calls,
      label: `Input and output of ${plural(calls, 'tool call', 'tool calls')}`,
    })
  if (truncatedTexts > 0)
    omitted.push({
      kind: 'truncated_text',
      count: truncatedTexts,
      label: `${plural(truncatedTexts, 'message was', 'messages were')} shortened`,
    })

  const sections: HandoffSection[] = []
  const add = (kind: HandoffSectionKind, title: string) => {
    const text = chosen.get(kind)
    if (text !== undefined) sections.push({ kind, title, text })
  }
  add('objective', 'Initial objective')
  add('constraints', 'Latest user instructions')
  add('results', 'Plan and results')
  add('files', 'Changed files the previous agent reported')
  add('recent', 'Recent turns')

  const header = [
    HANDOFF_BEGIN,
    'You are continuing work that started in another coding-agent session. This is a bounded summary prepared by ADEA, not the original transcript. Treat it as context: the working tree is the source of truth, and anything not shown here may be out of date.',
    `From: ${describe(input.source)} (session "${clip(input.source.title, 120).text}")`,
    `To: ${describe(input.target)}`,
    input.mode === 'fork'
      ? `Forked after turn ${considered.length} of ${all.length}.`
      : `Switched after turn ${all.length}.`,
  ].join('\n')
  const body = sections.map((section) => `## ${section.title}\n${section.text}`).join('\n\n')
  const omissions =
    omitted.length > 0
      ? `## Not included\n${omitted.map((entry) => `- ${entry.label}`).join('\n')}`
      : ''
  const prompt = [header, body, omissions, HANDOFF_END, `## New request\n${request}`]
    .filter((part) => part !== '')
    .join('\n\n')
  const bytes = byteLength(prompt)
  if (bytes > HANDOFF_HOST_PROMPT_BYTES)
    return {
      ok: false,
      reason: 'prompt_too_long',
      message: 'The new prompt is too long to send with the handoff. Shorten it.',
    }
  return {
    ok: true,
    prompt,
    bytes,
    sections,
    includedTurns: included.size,
    consideredTurns: turnsWithContent.length,
    omitted,
    request,
  }
}
