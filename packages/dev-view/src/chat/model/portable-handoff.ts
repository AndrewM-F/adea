// Provider-neutral, bounded context handoff (adea#399): what a new agent session is told about an
// earlier one when the target cannot reopen that conversation natively (another harness, a fork at
// an earlier turn). It is composed only from the chat's own projected transcript, which is already
// display-redacted and drops credential-classified events, never from the harness's native
// transcript, its hidden reasoning or its internal state. Tool output and reasoning are counted
// as left out, never copied. The person's new prompt is carried exactly as typed.
//
// The composition is pure: the dialog previews exactly the text the launch sends.
//
// Portions adapted from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.; see NOTICE), revisions
// a4eb11a6 and 0674346: the byte budget, the instruction-slot classifier, slash-command quoting
// in carried history, unwrapping an earlier handoff, and surrogate-safe clipping.
import { redactDisplay, type ChatTranscriptItem } from '../presentation'
import type { ChatResult } from './results'
import type { ChatTurn, ChatTurnEntry } from './turns'

/** `dev.session.launchHarness` takes an `initialPrompt` of at most 64 KiB. */
export const HANDOFF_HOST_PROMPT_BYTES = 65_536
// The budget is in UTF-8 bytes, the unit of the host's bound. The `_CHARS` names predate that;
// for ASCII the two agree, and for other scripts bytes are the pessimistic measure.
/** The handoff never takes the whole launch prompt: the target needs room for its own work. */
export const HANDOFF_MAX_CHARS = 48_000
export const HANDOFF_MIN_CHARS = 4_000
/** Used when the target's context window is not known. */
export const HANDOFF_DEFAULT_CHARS = 24_000
/** A rough, conservative bytes-per-token figure for sizing against a context window. */
const BYTES_PER_TOKEN = 3
/** The share of the target's context window the handoff may take. */
const CONTEXT_SHARE = 0.2

const OBJECTIVE_CHARS = 4_000
const CONSTRAINT_CHARS = 2_000
const CONSTRAINT_TURNS = 3
const TURN_USER_CHARS = 1_500
const TURN_ASSISTANT_CHARS = 3_000
const PLAN_ITEMS = 20
const FILE_PATHS = 50

/** The UTF-8 byte budget for a handoff into a target whose context window is `contextTokens`. */
export function handoffBudget(contextTokens?: number): number {
  if (contextTokens === undefined || !Number.isFinite(contextTokens) || contextTokens <= 0)
    return HANDOFF_DEFAULT_CHARS
  const bytes = Math.floor(contextTokens * BYTES_PER_TOKEN * CONTEXT_SHARE)
  return Math.min(HANDOFF_MAX_CHARS, Math.max(HANDOFF_MIN_CHARS, bytes))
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
  /**
   * UTF-8 byte budget for the carried context (see `handoffBudget`). The envelope and the new
   * prompt are outside it, and the whole prompt still fits the host's 64 KiB bound.
   */
  budgetChars?: number
}>

export type HandoffOmissionKind =
  | 'earlier_turns'
  | 'inherited_handoff'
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

// T3 Code ContextHandoffDelivery.ts:16-20 @ a4eb11a6. Some harnesses (Antigravity) run a known
// slash command found anywhere in the prompt, so a word joiner after the slash keeps one that is
// only quoted in history inert. A first word with a second slash is a path, not a command. Unlike
// the donor, a command already quoted (an earlier handoff's history) is not quoted twice.
const QUOTED_SLASH_COMMAND = /(?<=^|\s)\/(?=[^\s/\u2060][^\s/]*(?:\s|$))/gu
const quoteSlashCommands = (text: string) => text.replace(QUOTED_SLASH_COMMAND, '/\u2060')

/** The first `end` UTF-16 units, one fewer when the cut would split a surrogate pair. */
function headOf(text: string, end: number): string {
  // T3 Code ContextHandoffService.ts:115-123 @ a4eb11a6 (`compactText`).
  const last = text.charCodeAt(end - 1)
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end)
}

/** History text, redacted again, clipped to `limit` and with its slash commands quoted. */
function clip(text: string, limit: number): { text: string; cut: boolean } {
  const trimmed = text.trim()
  // Redact again on the way out: the projection already redacted for display, and this text leaves
  // the app for another provider.
  const safe = redactDisplay(trimmed, limit, { layout: true })
  const cut = safe.truncated || trimmed.length > limit
  const kept = cut
    ? `${headOf(safe.text, Math.min(safe.text.length, Math.max(0, limit - 1))).trimEnd()}…`
    : headOf(safe.text, safe.text.length)
  return { text: quoteSlashCommands(kept), cut }
}

// Commands that steer the old harness (compaction, model, effort, review, session control). They
// stay in Recent turns, but carry no instruction for the target. Adapted from T3 Code's
// `isInstruction` (handoffBudget.ts @ 0674346), which skips a bare `/compact`; Adea also types
// `/model`, `/effort` and `/thinking` into live TUIs itself (live-session-commands.ts).
const CONTROL_COMMAND =
  /^\/(?:clear|new|reset|resume|compact|model|effort|thinking|fast|review|security-review|init|help|cost|usage|status|context|config|settings|permissions|approvals|login|logout|exit|quit|memory|agents|mcp|hooks|doctor|undo|rewind|diff|copy|export|theme|vim|terminal-setup|ide|add-dir|statusline|output-style)(?=\s|$)/i
/** A bare `/word` line with nothing after it. A first word with a second slash is a path. */
const BARE_SLASH_COMMAND = /^\/[^\s/]+$/

/** One line that only runs a harness command: it fills no objective or instruction slot. */
export function isControlCommand(text: string): boolean {
  const line = text.trim()
  if (line.includes('\n')) return false
  return BARE_SLASH_COMMAND.test(line) || CONTROL_COMMAND.test(line)
}

/** What a session launched by an earlier handoff recorded as its first prompt, unwrapped. */
type InheritedHandoff = Readonly<{
  /** The earlier handoff's own initial objective, when its prompt carried one. */
  objective?: string
  /** What the person asked the earlier target; absent when the recorded prompt was cut short. */
  request?: string
}>

const OBJECTIVE_HEADING = '## Initial objective\n'
const REQUEST_HEADING = '## New request\n'
/** What can follow the objective in a handoff prompt; an objective may hold headings of its own. */
const NEXT_AFTER_OBJECTIVE =
  /\n\n(?:## (?:Latest user instructions|Plan and results|Changed files the previous agent reported|Recent turns|Not included)\n|\[End of ADEA context handoff\])/

/**
 * Reads a recorded prompt that is itself an ADEA handoff (A to B, now B to C), so the next
 * handoff carries its objective and request instead of nesting the whole envelope. Adapted from
 * T3 Code's inherited handoff history (ContextHandoffService.ts:156-236 @ a4eb11a6).
 */
function inheritedHandoff(text: string): InheritedHandoff | undefined {
  const trimmed = text.trim()
  if (!trimmed.startsWith(HANDOFF_BEGIN)) return undefined
  // The outermost request follows the last end marker; an older prompt may still nest others.
  const tail = `${HANDOFF_END}\n\n${REQUEST_HEADING}`
  const at = trimmed.lastIndexOf(tail)
  const envelope = at < 0 ? trimmed : trimmed.slice(0, at)
  const request = at < 0 ? undefined : trimmed.slice(at + tail.length)
  const start = envelope.indexOf(`\n\n${OBJECTIVE_HEADING}`)
  let objective: string | undefined
  if (start >= 0) {
    const body = envelope.slice(start + 2 + OBJECTIVE_HEADING.length)
    const next = body.search(NEXT_AFTER_OBJECTIVE)
    objective = (next < 0 ? body : body.slice(0, next)).trim() || undefined
  }
  return {
    ...(objective !== undefined ? { objective } : {}),
    ...(request !== undefined && request.trim() !== '' ? { request } : {}),
  }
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

const SECTION_TITLES: Readonly<Record<HandoffSectionKind, string>> = {
  objective: 'Initial objective',
  constraints: 'Latest user instructions',
  results: 'Plan and results',
  files: 'Changed files the previous agent reported',
  recent: 'Recent turns',
}
const SECTION_ORDER: readonly HandoffSectionKind[] = [
  'objective',
  'constraints',
  'results',
  'files',
  'recent',
]
/** A section's heading line plus the blank line that separates it from the one before. */
const sectionOverhead = (kind: HandoffSectionKind) => byteLength(`## ${SECTION_TITLES[kind]}\n`) + 2
const renderOmissions = (omitted: readonly HandoffOmission[]) =>
  omitted.length > 0
    ? `## Not included\n${omitted.map((entry) => `- ${entry.label}`).join('\n')}`
    : ''

/** A turn as the handoff reads it: an earlier handoff's prompt is unwrapped to what it asked. */
type ReadTurn = Readonly<{
  turn: ChatTurn
  /** 1-based position among all turns, as `### Turn n` shows it. */
  number: number
  asked?: string
  answered?: string
  /** It carries a user instruction: not a harness command, nor a status request a handoff sent. */
  instruction: boolean
  inherited?: InheritedHandoff
}>

function readTurn(turn: ChatTurn, index: number): ReadTurn {
  const raw = userText(turn.user)
  const answered = assistantText(turn.entries)
  const inherited = raw === undefined ? undefined : inheritedHandoff(raw)
  const asked = inherited ? inherited.request : raw
  const instruction =
    asked !== undefined &&
    !isControlCommand(asked) &&
    !(inherited !== undefined && asked.trim() === HANDOFF_DEFAULT_REQUEST)
  return {
    turn,
    number: index + 1,
    ...(asked !== undefined ? { asked } : {}),
    ...(answered !== undefined ? { answered } : {}),
    instruction,
    ...(inherited ? { inherited } : {}),
  }
}

/**
 * Composes the bounded handoff prompt. Sections are chosen by priority (the initial objective, the
 * latest user constraints, plan and results, changed files, then the newest turns) until the budget
 * is spent, and drawn in reading order. Everything left out is named in the prompt itself and in
 * `omitted`, so the provenance the person sees and the target reads agree.
 *
 * The budget and the host bound are in UTF-8 bytes. The envelope, the list of what was left out
 * (reserved at its widest) and the new prompt are measured first, so the prompt is refused only
 * when the new prompt alone cannot fit the host's bound; long history is cut instead.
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
  const read = considered.map(readTurn)
  const withContent = read.filter(
    (entry) =>
      entry.asked !== undefined || entry.answered !== undefined || entry.inherited !== undefined
  )
  const inheritedCount = read.filter((entry) => entry.inherited !== undefined).length

  // What is left out, but for the two counts selection decides: earlier turns and shortened texts.
  const omissionsFor = (notIncluded: number, truncated: number): HandoffOmission[] => {
    const omitted: HandoffOmission[] = []
    if (notIncluded > 0)
      omitted.push({
        kind: 'earlier_turns',
        count: notIncluded,
        label: `${plural(notIncluded, 'earlier turn', 'earlier turns')} did not fit the budget`,
      })
    if (inheritedCount > 0)
      omitted.push({
        kind: 'inherited_handoff',
        count: inheritedCount,
        label: `The rest of ${plural(inheritedCount, 'earlier handoff summary', 'earlier handoff summaries')} (only the objective and what was asked are carried)`,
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
        turn.entries.filter((entry) => entry.type === 'reasoning' || entry.type === 'method')
          .length,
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
    if (truncated > 0)
      omitted.push({
        kind: 'truncated_text',
        count: truncated,
        label: `${plural(truncated, 'message was', 'messages were')} shortened`,
      })
    return omitted
  }

  const header = [
    HANDOFF_BEGIN,
    'You are continuing work that started in another coding-agent session. This is a bounded summary prepared by ADEA, not the original transcript. Treat it as context: the working tree is the source of truth, and anything not shown here may be out of date.',
    `From: ${describe(input.source)} (session "${clip(input.source.title, 120).text}")`,
    `To: ${describe(input.target)}`,
    input.mode === 'fork'
      ? `Forked after turn ${considered.length} of ${all.length}.`
      : `Switched after turn ${all.length}.`,
  ].join('\n')
  const requestBlock = `${REQUEST_HEADING}${request}`
  // Every text that may be shortened: the objective, three instructions and each turn's two sides.
  const mostShortened = 1 + CONSTRAINT_TURNS + 2 * considered.length
  const widestOmissions = renderOmissions(omissionsFor(withContent.length, mostShortened))
  // Header, body, omissions, end marker and request are joined by blank lines.
  const envelope =
    byteLength(header) +
    byteLength(widestOmissions) +
    byteLength(HANDOFF_END) +
    byteLength(requestBlock) +
    4 * 2
  if (envelope > HANDOFF_HOST_PROMPT_BYTES)
    return {
      ok: false,
      reason: 'prompt_too_long',
      message: `The new prompt is too long to send with the handoff: the launch prompt holds ${HANDOFF_HOST_PROMPT_BYTES / 1024} KiB. Shorten it.`,
    }

  let truncatedTexts = 0
  let remaining = Math.min(Math.max(0, budget), HANDOFF_HOST_PROMPT_BYTES - envelope)
  const chosen = new Map<HandoffSectionKind, string>()
  /** Takes a whole section when it fits; a shortened text counts only once it is carried. */
  const fits = (kind: HandoffSectionKind, text: string | undefined, shortened = false): boolean => {
    if (text === undefined || text === '') return false
    const cost = sectionOverhead(kind) + byteLength(text)
    if (cost > remaining) return false
    remaining -= cost
    chosen.set(kind, text)
    if (shortened) truncatedTexts += 1
    return true
  }

  const included = new Set<string>()
  /** Turns whose user text the objective or the instructions already show. */
  const shownAbove = new Set<string>()

  // The objective: the first instruction, or what an earlier handoff named as its objective when
  // that comes first.
  const origin = read.find((entry) => entry.instruction || entry.inherited?.objective !== undefined)
  const inheritedObjective = origin?.inherited?.objective
  const objectiveText = inheritedObjective ?? (origin?.instruction ? origin.asked : undefined)
  if (origin && objectiveText !== undefined) {
    const objective = clip(objectiveText, OBJECTIVE_CHARS)
    if (fits('objective', objective.text, objective.cut)) {
      included.add(origin.turn.id)
      if (inheritedObjective === undefined) shownAbove.add(origin.turn.id)
    }
  }

  const constraintTurns = read
    // The turn the objective came from is not an instruction too, unless an earlier handoff named
    // the objective: then what that handoff asked is the latest instruction it carries.
    .filter((entry) => entry.instruction && !(entry === origin && inheritedObjective === undefined))
    .slice(-CONSTRAINT_TURNS)
  if (constraintTurns.length > 0) {
    // Newest first matters most; keep as many as fit, drawn oldest first.
    const lines: string[] = []
    for (const entry of constraintTurns.toReversed()) {
      const clipped = clip(entry.asked!, CONSTRAINT_CHARS)
      const line = `- ${clipped.text.replace(/\n/g, '\n  ')}`
      const cost = byteLength(line) + (lines.length === 0 ? sectionOverhead('constraints') : 1)
      if (cost > remaining) break
      lines.unshift(line)
      remaining -= cost
      if (clipped.cut) truncatedTexts += 1
      included.add(entry.turn.id)
      shownAbove.add(entry.turn.id)
    }
    if (lines.length > 0) chosen.set('constraints', lines.join('\n'))
  }

  const facts = resultFacts(considered)
  fits('results', resultsText(facts))
  fits('files', filesText(facts))

  // The newest turns, as many as the rest of the budget allows. A user text already shown above is
  // not repeated; its reply still is.
  const recent: string[] = []
  for (const entry of withContent.toReversed()) {
    const asked =
      entry.asked === undefined
        ? undefined
        : shownAbove.has(entry.turn.id)
          ? { text: '(see above)', cut: false }
          : clip(entry.asked, TURN_USER_CHARS)
    const answered =
      entry.answered === undefined ? undefined : clip(entry.answered, TURN_ASSISTANT_CHARS)
    if (asked === undefined && answered === undefined) continue
    const block = [
      `### Turn ${entry.number}`,
      ...(asked !== undefined ? [`User: ${asked.text}`] : []),
      ...(answered !== undefined ? [`Assistant: ${answered.text}`] : []),
    ].join('\n')
    const cost = byteLength(block) + (recent.length === 0 ? sectionOverhead('recent') : 2)
    if (cost > remaining) break
    remaining -= cost
    recent.unshift(block)
    if (asked?.cut) truncatedTexts += 1
    if (answered?.cut) truncatedTexts += 1
    included.add(entry.turn.id)
  }
  if (recent.length > 0) chosen.set('recent', recent.join('\n\n'))

  const notIncluded = withContent.filter((entry) => !included.has(entry.turn.id)).length
  const omitted = omissionsFor(notIncluded, truncatedTexts)

  const sections: HandoffSection[] = []
  for (const kind of SECTION_ORDER) {
    const text = chosen.get(kind)
    if (text !== undefined) sections.push({ kind, title: SECTION_TITLES[kind], text })
  }

  const body = sections.map((section) => `## ${section.title}\n${section.text}`).join('\n\n')
  const prompt = [header, body, renderOmissions(omitted), HANDOFF_END, requestBlock]
    .filter((part) => part !== '')
    .join('\n\n')
  const bytes = byteLength(prompt)
  // Unreachable by construction; kept so a later change to the accounting cannot pass the bound.
  if (bytes > HANDOFF_HOST_PROMPT_BYTES)
    return {
      ok: false,
      reason: 'prompt_too_long',
      message: 'The handoff does not fit the launch prompt. Shorten the new prompt.',
    }
  return {
    ok: true,
    prompt,
    bytes,
    sections,
    includedTurns: included.size,
    consideredTurns: withContent.length,
    omitted,
    request,
  }
}
