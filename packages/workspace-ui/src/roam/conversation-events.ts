// Draws a Roam conversation with the transcript every other harness uses: its entries and the run
// under way become the events `ChatTranscript` reads. An answer keeps the same names while it is
// written and once it is an entry, so nothing on screen is rebuilt when a run ends.
import {
  decodeRuntimeCallPayload,
  RUNTIME_CALL_JSON_STRING_MAX,
  type RuntimeCallJson,
} from '@adea-ai/types/dev-runtime-wire'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'
import type {
  RoamConversationTarget,
  RoamEntry,
  RoamLive,
  RoamPart,
  RoamTool,
} from '@adea-ai/types/roam/conversation'

import type { RoamConversationState } from './conversation-store'
import { sentText } from './sent-text'
import { KEY_REFUSED, keyRefused } from './session-words'

/** The transcript draws this much of one text, and an event holds this many bytes. */
const TEXT_MAX = 32_000
const TEXT_BYTES_MAX = 48 * 1024
const THINKING_MAX = 4096
const encoder = new TextEncoder()
const bytes = (text: string) => encoder.encode(text).byteLength
/** A cut can split a pair of units that make one character; an event takes no half. */
const wellFormed = (text: string) =>
  text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD')
const fits = (text: string) => text.length <= TEXT_MAX && bytes(text) <= TEXT_BYTES_MAX

/** The event that stands for an entry; `entryOfEvent` reads it back. */
export const eventOfEntry = (id: number) => `entry-${id}`
export const entryOfEvent = (eventId: string): number | undefined => {
  const id = /^entry-(\d+)$/.exec(eventId)?.[1]
  return id === undefined ? undefined : Number(id)
}

/** A long text in pieces that each draw whole: cut between paragraphs, with an open code block
 * closed in one piece and opened again in the next. */
export function textPieces(text: string): readonly string[] {
  if (fits(text)) return [text]
  const pieces: string[] = []
  let piece = ''
  let fence = ''
  const close = () => {
    if (piece.trim()) pieces.push(fence ? `${piece}\n${/^[`~]+/.exec(fence)![0]}` : piece)
    piece = ''
  }
  const add = (line: string) => {
    const next = piece ? `${piece}\n${line}` : line
    if (fits(next)) {
      piece = next
      return
    }
    close()
    piece = fence ? `${fence}\n${line}` : line
  }
  for (const line of text.split('\n')) {
    const mark = /^ {0,3}((?:`{3,}|~{3,}).*)$/.exec(line)?.[1]
    // A single line can be longer than a piece, such as a data URL.
    for (let at = 0; at === 0 || at < line.length; at += 8_000) add(line.slice(at, at + 8_000))
    if (mark && !fence) fence = mark
    else if (mark && mark.trim().startsWith(/^[`~]+/.exec(fence)![0])) fence = ''
  }
  close()
  return pieces
}

const inlineFits = (text: string, max: number) =>
  text.length <= max && bytes(JSON.stringify(text)) <= max * 2

/** The start and the end of a text that is too long to draw whole. */
function cut(text: string, max = RUNTIME_CALL_JSON_STRING_MAX): string {
  if (inlineFits(text, max)) return text
  const shorter = (half: number) =>
    wellFormed(
      `${text.slice(0, half)}\n… ${text.length - 2 * half} characters left out …\n${text.slice(-half)}`
    )
  const most = shorter(Math.floor(max / 2) - 64)
  // Text that takes more bytes than letters, down to six for each control character.
  return inlineFits(most, max) ? most : shorter(Math.floor(max / 7))
}

/** A tool's input as the transcript takes it; one that is too large or too deep becomes its text. */
function inputOf(value: unknown): RuntimeCallJson {
  try {
    decodeRuntimeCallPayload(
      {
        schemaVersion: 1,
        callId: 'input',
        phase: 'requested',
        permissionEligibility: 'unknown',
        input: { type: 'inline', value },
      },
      'tool.requested'
    )
    return value as RuntimeCallJson
  } catch {
    return cut(JSON.stringify(value) ?? '')
  }
}

/** Why an answer has no text, in words. `error` is what the model provider said. */
function failureText(stop: string, error: string | undefined): string | undefined {
  if (stop === 'aborted') return 'Stopped.'
  if (stop === 'error' && keyRefused(error)) return KEY_REFUSED
  if (stop === 'error') return error ? `The model failed: ${error}` : 'The model failed.'
  if (stop === 'length') return 'The answer reached the model’s length limit.'
  return undefined
}

/** A tool's text ends with what Roam says about the call itself; the model reads it in this form. */
const ABOUT_CALL = /<harness>\n(\[(?:error|warn)\] [\s\S]*)\n<\/harness>\s*$/
const resultText = (text: string) =>
  text.replace(ABOUT_CALL, (_, about: string) =>
    about.replace(/^\[(?:error|warn)\] /gm, '').replace(/^Tool \S+ was aborted$/m, 'Stopped.')
  )

type Place = {
  /** The entry that began the turn; 0 before the first one held. */
  turn: number
  /** Which answer of the turn this is. */
  step: number
}

type Made = Readonly<{ kind: RuntimeEvent['kind']; id: string; payload: unknown; local?: boolean }>

const call = (id: string, phase: string, rest: Record<string, unknown>): Made => ({
  kind: `tool.${phase}` as RuntimeEvent['kind'],
  id: `${id}:${phase}`,
  payload: { schemaVersion: 1, callId: id, phase, permissionEligibility: 'unknown', ...rest },
  local: true,
})
const inline = (value: RuntimeCallJson) => ({ type: 'inline' as const, value })

const step = (id: string, title: string, text: string): Made => ({
  kind: 'turn.method_step_summary',
  id,
  payload: {
    schemaVersion: 1,
    provenance: 'source_reported',
    visibility: 'user_visible',
    format: 'snapshot',
    revision: 0,
    text: wellFormed(text.slice(0, THINKING_MAX)),
    methodId: id,
    stepId: id,
    position: 0,
    title,
    status: 'completed',
  },
})

/** The parts of one answer, written or being written. */
const answer = (
  parts: readonly RoamPart[],
  place: Place,
  calls: Map<string, string>,
  live: boolean
) =>
  parts.flatMap((part, index): Made[] => {
    const name = `${place.turn}.${place.step}.${index}`
    if (part.type === 'call') {
      // Some providers number their calls from the start in each answer, so the place names it.
      const id = `call-${name}`
      calls.set(part.call, id)
      return [
        call(id, 'requested', {
          name: part.name.slice(0, 256) || 'tool',
          ...(live ? {} : { input: inline(inputOf(part.arguments)) }),
        }),
      ]
    }
    if (part.type === 'text')
      return !part.text.trim()
        ? []
        : textPieces(wellFormed(part.text)).map((text, piece) => ({
            kind: 'turn.assistant_message' as const,
            id: `text-${name}.${piece}`,
            payload: { messageId: `${name}.${piece}`, text, supersedes: 'deltas' },
          }))
    const text = wellFormed(part.text)
    const thoughts: Made[] = []
    for (let at = 0; at < text.length; at += THINKING_MAX)
      thoughts.push({
        kind: 'turn.reasoning_summary',
        id: `thinking-${name}.${at / THINKING_MAX}`,
        payload: {
          schemaVersion: 1,
          provenance: 'source_reported',
          visibility: 'user_visible',
          format: 'snapshot',
          revision: 0,
          text: wellFormed(text.slice(at, at + THINKING_MAX)),
          summaryId: `${name}.${at / THINKING_MAX}`,
          // Only the last thing being written still grows.
          status:
            live && index === parts.length - 1 && at + THINKING_MAX >= text.length
              ? 'streaming'
              : 'completed',
        },
      })
    return thoughts
  })

const entryEvents = (entry: RoamEntry, place: Place, calls: Map<string, string>): Made[] => {
  const id = eventOfEntry(entry.id)
  switch (entry.type) {
    case 'input':
    case 'chat': {
      // Roam's own note that a request was answered has no words; the request itself is drawn.
      if (entry.author.kind === 'system' && !entry.text.trim()) return []
      const said = sentText(entry.text)
      return [
        {
          kind: 'turn.user_input',
          id,
          payload: {
            text:
              wellFormed(fits(said) ? said : cut(said, 16_000)) ||
              (entry.type === 'input' && entry.images.length ? 'Image' : 'Message'),
          },
        },
      ]
    }
    case 'answer': {
      const made = answer(entry.parts, place, calls, false)
      const failed = failureText(entry.stop, entry.error)
      if (failed)
        made.push({
          kind: 'turn.result',
          id,
          payload: {
            messageId: id,
            summary: wellFormed(failed.slice(0, 8_000)),
            // A person's stop went as it should.
            isError: entry.stop !== 'aborted',
          },
        })
      return made
    }
    case 'result': {
      const callId = calls.get(entry.call) ?? `call-${place.turn}.${id}`
      const pictures = entry.images.length
      const text = [
        resultText(entry.text),
        pictures ? `${pictures} ${pictures === 1 ? 'image' : 'images'}` : '',
        entry.truncated ? '(cut short)' : '',
      ]
        .filter(Boolean)
        .join('\n')
      return [
        call(callId, entry.failed ? 'failed' : 'completed', {
          name: entry.name.slice(0, 256) || 'tool',
          output: inline(cut(text)),
        }),
      ]
    }
    case 'compaction':
      return [step(id, 'Earlier conversation summarized for the model', entry.summary)]
    case 'reset':
      return [step(id, 'Started again without the earlier conversation', '')]
    default:
      return []
  }
}

const liveEvents = (
  live: RoamLive,
  place: Place,
  calls: Map<string, string>,
  done: ReadonlySet<string>
) => {
  const made = answer(live.parts, place, calls, true)
  const nameOf = (tool: Pick<RoamTool, 'call'>) => {
    const id = calls.get(tool.call) ?? `call-${place.turn}.live.${calls.size}`
    calls.set(tool.call, id)
    return id
  }
  for (const tool of live.tools) {
    if (done.has(tool.call)) continue
    const shown = calls.has(tool.call)
    const id = nameOf(tool)
    const parent = tool.parent === undefined ? undefined : nameOf({ call: tool.parent })
    const about = {
      name: tool.name.slice(0, 256) || 'tool',
      ...(parent && parent !== id ? { parentCallId: parent } : {}),
      ...(shown || tool.arguments === undefined ? {} : { input: inline(inputOf(tool.arguments)) }),
    }
    const text = tool.error ? [tool.output, tool.error].filter(Boolean).join('\n') : tool.output
    const output = text ? { output: inline(cut(text, shown ? undefined : 8_000)) } : {}
    if (tool.status === 'done')
      made.push(
        call(id, tool.failed ? 'failed' : 'completed', {
          ...about,
          ...output,
          ...(tool.durationMs === undefined
            ? {}
            : { durationMs: Math.max(0, Math.round(tool.durationMs)) }),
        })
      )
    else
      made.push(
        call(id, tool.status === 'pending' ? 'started' : 'progress', { ...about, ...output })
      )
  }
  return made
}

/** Makes the events of one conversation. An entry that did not change keeps its event objects,
 * which is what lets the transcript redraw only the turn that is written now. */
export function createRoamTranscript(
  target: RoamConversationTarget
): (state: Pick<RoamConversationState, 'entries' | 'live'>) => readonly RuntimeEvent[] {
  const session = `roam:${target.session}:${target.conversation}`.slice(0, 256)
  const known = new WeakMap<RoamEntry, { sign: string; events: readonly RuntimeEvent[] }>()

  const eventsOf = (made: readonly Made[], seq: number, at: number): RuntimeEvent[] =>
    made.map(({ kind, id, payload, local }, index) => {
      const when = new Date(at).toISOString()
      return {
        schemaVersion: 1,
        eventId: id,
        runtimeSessionId: session,
        harnessRunId: session,
        generation: 0,
        seq: String(seq * 1000 + index),
        occurredAt: when,
        receivedAt: when,
        source: 'native',
        sourceEventId: id,
        confidence: 'authoritative',
        classification: local ? 'restricted_local' : 'workspace_private',
        kind,
        payload,
      } as RuntimeEvent
    })

  return ({ entries, live }) => {
    const events: RuntimeEvent[] = []
    const place: Place = { turn: 0, step: 0 }
    const calls = new Map<string, string>()
    const done = new Set<string>()
    let at = 0
    for (const [index, entry] of entries.entries()) {
      at = entry.at ?? at
      if (entry.type === 'input' || entry.type === 'chat') {
        place.turn = entry.id
        place.step = 0
      }
      if (entry.type === 'result') done.add(entry.call)
      else if (entry.type === 'answer')
        for (const part of entry.parts) if (part.type === 'call') done.delete(part.call)
      const sign = `${place.turn}.${place.step}.${entry.type === 'result' ? calls.get(entry.call) : ''}`
      let held = known.get(entry)
      if (held?.sign !== sign) {
        held = { sign, events: eventsOf(entryEvents(entry, place, calls), entry.id, at) }
        known.set(entry, held)
      } else if (entry.type === 'answer')
        entry.parts.forEach((part, partIndex) => {
          if (part.type === 'call')
            calls.set(part.call, `call-${place.turn}.${place.step}.${partIndex}`)
        })
      // Roam asked the model again by itself: only how the last try ended is news.
      const retried =
        entry.type === 'answer' && entry.stop === 'error' && entries[index + 1]?.type === 'answer'
      events.push(
        ...(retried ? held.events.filter(({ kind }) => kind !== 'turn.result') : held.events)
      )
      if (entry.type === 'answer') place.step += 1
    }
    if (live && (live.working || live.tools.length || live.parts.length))
      events.push(
        ...eventsOf(liveEvents(live, place, calls, done), (entries.at(-1)?.id ?? 0) + 1, at)
      )
    return events
  }
}

/** The event to scroll to for an entry. An answer has one for each part: its first words count. */
export function eventForEntry(
  target: RoamConversationTarget,
  entries: readonly RoamEntry[],
  id: number
): string | undefined {
  const events = createRoamTranscript(target)({ entries }).filter(
    ({ seq }) => Math.floor(Number(seq) / 1000) === id
  )
  return (events.find(({ kind }) => kind === 'turn.assistant_message') ?? events[0])?.eventId
}
