// Encoded frames of the workspace event stream (adea#286 R1/R2, adea#287 A2).
//
// The client (packages/data/src/events.ts, `handleFrame`) reads these frames: `workspace.position`,
// `resync_required`, `stream_unavailable`, `workspace.withheld` and `workspace.audience_changed` carry
// exactly the keys the client checks, and `workspace.event` carries the WorkspaceEventEnvelope. The
// validators below apply those key sets strictly, so a frame with an extra key (for example a
// serialized Effect tag) is a contract break. `parseSseFrames` reads the wire text the route wrote.

export type Problem = string

export type SseFrame = { id: string | null; event: string; data: string }

/** Frames of an SSE body. Comment lines (heartbeats) are skipped. */
export function parseSseFrames(text: string): SseFrame[] {
  return text
    .split('\n\n')
    .map((block) => {
      const frame: SseFrame = { id: null, event: 'message', data: '' }
      let seen = false
      for (const line of block.split('\n')) {
        if (line.startsWith(':') || line === '') continue
        const separator = line.indexOf(':')
        const field = separator === -1 ? line : line.slice(0, separator)
        // `retry` is connection advice, not a frame.
        if (field === 'retry') continue
        seen = true
        const value = separator === -1 ? '' : line.slice(separator + 1).replace(/^ /, '')
        if (field === 'id') frame.id = value
        else if (field === 'event') frame.event = value
        else if (field === 'data') frame.data = frame.data ? `${frame.data}\n${value}` : value
      }
      return seen ? frame : null
    })
    .filter((frame): frame is SseFrame => frame !== null)
}

const RESYNC_REASONS = [
  'cursor-expired',
  'cursor-foreign-workspace',
  'cursor-malformed',
  'cursor-unavailable',
  'cursor-ahead-of-head',
  'cursor-behind-retained-window',
] as const
const END_REASONS = ['draining', 'membership-revoked', 'session-revoked'] as const
const ENVELOPE_KEYS = [
  'aggregateId',
  'aggregateType',
  'actor',
  'eventId',
  'eventType',
  'occurredAt',
  'payload',
  'schemaVersion',
  'workspaceSequence',
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseData(
  frame: SseFrame,
  path: string,
  problems: Problem[]
): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(frame.data)
    if (!isRecord(value)) {
      problems.push(`${path}: data is not an object`)
      return null
    }
    return value
  } catch {
    problems.push(`${path}: data is not JSON`)
    return null
  }
}

function exactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
  path: string,
  problems: Problem[]
) {
  for (const key of Object.keys(value))
    if (!keys.includes(key)) problems.push(`${path}: unexpected key ${key}`)
  for (const key of keys) if (!(key in value)) problems.push(`${path}: missing key ${key}`)
}

const isSequence = (value: unknown, min: number) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min

export function sseFrameProblems(frame: SseFrame, index = 0): Problem[] {
  const path = `frame[${index}] ${frame.event}`
  const problems: Problem[] = []
  switch (frame.event) {
    case 'workspace.position': {
      if (frame.id === null) problems.push(`${path}: no cursor id`)
      const data = parseData(frame, path, problems)
      if (data) {
        exactKeys(data, ['workspaceSequence'], path, problems)
        if (!isSequence(data.workspaceSequence, 0))
          problems.push(`${path}.workspaceSequence: not a sequence`)
      }
      return problems
    }
    case 'workspace.withheld':
    case 'workspace.audience_changed': {
      if (frame.id === null) problems.push(`${path}: no cursor id`)
      const data = parseData(frame, path, problems)
      if (data) {
        exactKeys(data, ['workspaceSequence'], path, problems)
        if (!isSequence(data.workspaceSequence, 1))
          problems.push(`${path}.workspaceSequence: not a sequence`)
      }
      return problems
    }
    case 'workspace.event': {
      if (frame.id === null) problems.push(`${path}: no cursor id`)
      const data = parseData(frame, path, problems)
      if (data) {
        exactKeys(data, ENVELOPE_KEYS, path, problems)
        if (typeof data.eventId !== 'string') problems.push(`${path}.eventId: not a string`)
        if (typeof data.eventType !== 'string') problems.push(`${path}.eventType: not a string`)
        if (typeof data.occurredAt !== 'string') problems.push(`${path}.occurredAt: not a string`)
        if (typeof data.schemaVersion !== 'number')
          problems.push(`${path}.schemaVersion: not a number`)
        if (!isSequence(data.workspaceSequence, 1))
          problems.push(`${path}.workspaceSequence: not a sequence`)
      }
      return problems
    }
    case 'resync_required': {
      if (frame.id === null) problems.push(`${path}: no cursor id`)
      const data = parseData(frame, path, problems)
      if (data) {
        exactKeys(data, ['reason'], path, problems)
        if (!(RESYNC_REASONS as readonly unknown[]).includes(data.reason))
          problems.push(`${path}.reason: not a resync reason`)
      }
      return problems
    }
    case 'stream_unavailable': {
      const data = parseData(frame, path, problems)
      if (data) {
        exactKeys(data, ['reason'], path, problems)
        if (!(END_REASONS as readonly unknown[]).includes(data.reason))
          problems.push(`${path}.reason: not an end reason`)
      }
      return problems
    }
    default:
      return [`${path}: not a frame the client reads`]
  }
}

export function sseBodyProblems(text: string): Problem[] {
  return parseSseFrames(text).flatMap((frame, index) => sseFrameProblems(frame, index))
}

/** One encoded example per frame kind, as the stream writes it. */
export const eventStreamFixtures = {
  position: 'id: c1\nevent: workspace.position\ndata: {"workspaceSequence":4}\n\n',
  withheld: 'id: c2\nevent: workspace.withheld\ndata: {"workspaceSequence":7}\n\n',
  resync: 'id: c3\nevent: resync_required\ndata: {"reason":"cursor-expired"}\n\n',
  unavailable: 'event: stream_unavailable\ndata: {"reason":"draining"}\n\n',
} as const
