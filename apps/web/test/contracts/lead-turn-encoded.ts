// Encoded response contract of the lead-turn read family (adea#286 R1, R2; adea#287 A2).
//
// Mirrors `ApiLeadTurnStatus`, `ApiLeadTurnResponse`, `ApiChannelLeadTurnResponse` and
// `ApiChannelLeadTurnsResponse` in packages/api-client/src/lead-turns.ts. Optional keys may be absent
// but never carry an undefined or an unlisted key; the closed sets are the client's unions.

import type {
  ApiChannelLeadTurnResponse,
  ApiChannelLeadTurnsResponse,
  ApiLeadTurnResponse,
} from '@adea-ai/api-client'

export type Problem = string

const RUNTIME_STATES = [
  'starting',
  'running',
  'awaiting_input',
  'cancelling',
  'completed',
  'failed',
  'cancelled',
  'timed_out',
  'unknown',
] as const
const STATUS_STATES = ['blocked', 'prepared', 'dispatch_pending', ...RUNTIME_STATES] as const
const REASON_CODES = [
  'ADMISSION_SERVICE_UNAVAILABLE',
  'AUTHORITY_CHANGED',
  'RUNTIME_UNAVAILABLE',
  'RUNTIME_RESPONSE_INVALID',
  'PUBLICATION_WITHHELD',
  'FUNDING_CONFIRMATION_REQUIRED',
  'REQUESTED_MODEL_MISMATCH',
  'REQUESTED_PAYER_MISMATCH',
  'MODEL_NOT_READY',
] as const

const STATUS_KEYS = [
  'schemaVersion',
  'intentId',
  'messageId',
  'state',
  'availability',
  'reasonCode',
  'readinessReason',
  'dispatchId',
  'executionId',
  'attemptId',
  'selectionRef',
  'selectionRevision',
  'preparationRef',
  'preparationExpiresAt',
  'childAllowance',
  'runtimeSessionId',
  'runtimeNodeRefId',
  'handoffTarget',
  'observedTarget',
  'observedAt',
  'cancelRequestedAt',
  'publishedMessageId',
  'childPublicationRefusals',
  'publicationRefusal',
] as const
const REQUIRED_STATUS_KEYS = [
  'schemaVersion',
  'intentId',
  'messageId',
  'state',
  'availability',
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function closedKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  required: readonly string[],
  path: string,
  problems: Problem[]
) {
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) problems.push(`${path}: unexpected key ${key}`)
  for (const key of required) if (!(key in value)) problems.push(`${path}: missing key ${key}`)
}

export function leadTurnStatusProblems(value: unknown, path = 'leadTurn'): Problem[] {
  if (!isRecord(value)) return [`${path}: not an object`]
  const problems: Problem[] = []
  closedKeys(value, STATUS_KEYS, REQUIRED_STATUS_KEYS, path, problems)
  for (const key of Object.keys(value))
    if (value[key] === undefined) problems.push(`${path}.${key}: undefined`)
  if (value.schemaVersion !== 'adea-lead-turn/v1')
    problems.push(`${path}.schemaVersion: not adea-lead-turn/v1`)
  for (const key of ['intentId', 'messageId'])
    if (key in value && typeof value[key] !== 'string')
      problems.push(`${path}.${key}: not a string`)
  if ('state' in value && !(STATUS_STATES as readonly unknown[]).includes(value.state))
    problems.push(`${path}.state: not a lead turn state`)
  if (
    'availability' in value &&
    value.availability !== 'available' &&
    value.availability !== 'unavailable'
  )
    problems.push(`${path}.availability: not available or unavailable`)
  if ('reasonCode' in value && !(REASON_CODES as readonly unknown[]).includes(value.reasonCode))
    problems.push(`${path}.reasonCode: not a reason code`)
  if ('selectionRevision' in value && typeof value.selectionRevision !== 'number')
    problems.push(`${path}.selectionRevision: not a number`)
  if ('handoffTarget' in value && !isRecord(value.handoffTarget))
    problems.push(`${path}.handoffTarget: not an object`)
  return problems
}

export function leadTurnResponseProblems(value: unknown): Problem[] {
  if (!isRecord(value)) return ['response: not an object']
  const problems: Problem[] = []
  closedKeys(value, ['leadTurn', 'machineQueue'], ['leadTurn'], 'response', problems)
  return [...problems, ...leadTurnStatusProblems(value.leadTurn, 'response.leadTurn')]
}

export function channelLeadTurnResponseProblems(value: unknown): Problem[] {
  if (!isRecord(value)) return ['channel response: not an object']
  const problems: Problem[] = []
  closedKeys(value, ['leadTurn'], ['leadTurn'], 'channel', problems)
  if (value.leadTurn !== null)
    problems.push(...leadTurnStatusProblems(value.leadTurn, 'channel.leadTurn'))
  return problems
}

export function channelLeadTurnsResponseProblems(value: unknown): Problem[] {
  if (!isRecord(value)) return ['channel list: not an object']
  const problems: Problem[] = []
  closedKeys(value, ['leadTurns'], ['leadTurns'], 'channel list', problems)
  if (!Array.isArray(value.leadTurns)) problems.push('channel list.leadTurns: not an array')
  else
    value.leadTurns.forEach((turn, index) =>
      problems.push(...leadTurnStatusProblems(turn, `channel list.leadTurns[${index}]`))
    )
  return problems
}

/** One encoded example per read response, as the read route writes it. */
export const leadTurnFixtures = {
  status: {
    leadTurn: {
      schemaVersion: 'adea-lead-turn/v1',
      intentId: '5b1d8f0e-6c1a-4f5e-9a7b-2c3d4e5f6a7b',
      messageId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
      state: 'running',
      availability: 'available',
      runtimeSessionId: 'session_1',
      selectionRevision: 3,
    },
  },
  refusedStatus: {
    leadTurn: {
      schemaVersion: 'adea-lead-turn/v1',
      intentId: '5b1d8f0e-6c1a-4f5e-9a7b-2c3d4e5f6a7b',
      messageId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
      state: 'blocked',
      availability: 'unavailable',
      reasonCode: 'MODEL_NOT_READY',
    },
  },
  channelLatestNone: { leadTurn: null },
  channelRecent: { leadTurns: [] },
} as const

/** The same fixtures, typed with the client's own response types (adea#286 C2). */
export const leadTurnClientTyped = {
  status: leadTurnFixtures.status satisfies ApiLeadTurnResponse,
  refusedStatus: leadTurnFixtures.refusedStatus satisfies ApiLeadTurnResponse,
  channelLatestNone: leadTurnFixtures.channelLatestNone satisfies ApiChannelLeadTurnResponse,
  channelRecent: leadTurnFixtures.channelRecent satisfies ApiChannelLeadTurnsResponse,
}
