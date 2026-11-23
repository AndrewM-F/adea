// Encoded response contract of the addressed-turn family (adea#286 R1, R2; adea#287 A2).
//
// The client decodes these bodies as the `ApiAddressedTurn*` types in packages/api-client
// (addressed-turns.ts). Each validator below mirrors one of those types: the exact key set (no extra
// keys, so no Effect class, Cause or internal tag can serialize), the primitive type of every key, and
// the nullable keys the type allows to be null. A failure names the path that broke the contract.

import type {
  ApiAddressedTurnCancelResponse,
  ApiAddressedTurnPage,
  ApiAddressedTurnResponse,
} from '@adea-ai/api-client'

export type Problem = string

const STATES = ['claimed', 'dispatching', 'responded', 'superseded', 'cancelled'] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function exactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
  path: string,
  problems: Problem[]
) {
  const extra = Object.keys(value).filter((key) => !keys.includes(key))
  const missing = keys.filter((key) => !(key in value))
  if (extra.length) problems.push(`${path}: unexpected keys ${extra.join(', ')}`)
  if (missing.length) problems.push(`${path}: missing keys ${missing.join(', ')}`)
}

const isString = (value: unknown) => typeof value === 'string'
const isNumber = (value: unknown) => typeof value === 'number' && Number.isFinite(value)
const isNullableString = (value: unknown) => value === null || isString(value)

export function addressedTurnProblems(value: unknown, path = 'turn'): Problem[] {
  const problems: Problem[] = []
  if (!isRecord(value)) return [`${path}: not an object`]
  exactKeys(
    value,
    [
      'id',
      'causalId',
      'channelId',
      'triggerMessageId',
      'agentId',
      'addressedLabel',
      'addresserUserId',
      'dispatchRevision',
      'parentTurnId',
      'depth',
      'budget',
      'state',
      'dispatched',
      'leadTurnIntentId',
      'responseMessageId',
      'createdAt',
      'updatedAt',
    ],
    path,
    problems
  )
  for (const key of [
    'id',
    'causalId',
    'channelId',
    'triggerMessageId',
    'agentId',
    'addressedLabel',
    'addresserUserId',
    'createdAt',
    'updatedAt',
  ])
    if (key in value && !isString(value[key])) problems.push(`${path}.${key}: not a string`)
  if ('dispatchRevision' in value && !isNumber(value.dispatchRevision))
    problems.push(`${path}.dispatchRevision: not a number`)
  if ('depth' in value && !isNumber(value.depth)) problems.push(`${path}.depth: not a number`)
  if ('parentTurnId' in value && !isNullableString(value.parentTurnId))
    problems.push(`${path}.parentTurnId: not string or null`)
  if ('leadTurnIntentId' in value && !isNullableString(value.leadTurnIntentId))
    problems.push(`${path}.leadTurnIntentId: not string or null`)
  if ('responseMessageId' in value && !isNullableString(value.responseMessageId))
    problems.push(`${path}.responseMessageId: not string or null`)
  if ('dispatched' in value && typeof value.dispatched !== 'boolean')
    problems.push(`${path}.dispatched: not a boolean`)
  if ('state' in value && !(STATES as readonly unknown[]).includes(value.state))
    problems.push(`${path}.state: not a turn state`)
  const budget = value.budget
  if (!isRecord(budget)) problems.push(`${path}.budget: not an object`)
  else {
    exactKeys(budget, ['maxDepth', 'maxTurns'], `${path}.budget`, problems)
    if (!isNumber(budget.maxDepth) || !isNumber(budget.maxTurns))
      problems.push(`${path}.budget: limits are not numbers`)
  }
  return problems
}

export function addressedTurnResponseProblems(value: unknown): Problem[] {
  if (!isRecord(value)) return ['response: not an object']
  const problems: Problem[] = []
  exactKeys(value, ['created', 'dispatch', 'turn'], 'response', problems)
  if (typeof value.created !== 'boolean') problems.push('response.created: not a boolean')
  if (value.dispatch !== 'admitted' && value.dispatch !== 'not_lead')
    problems.push('response.dispatch: not admitted or not_lead')
  return [...problems, ...addressedTurnProblems(value.turn, 'response.turn')]
}

export function addressedTurnCancelResponseProblems(value: unknown): Problem[] {
  if (!isRecord(value)) return ['cancel: not an object']
  const problems: Problem[] = []
  exactKeys(value, ['runtimeCancelRequested', 'turn'], 'cancel', problems)
  if (typeof value.runtimeCancelRequested !== 'boolean')
    problems.push('cancel.runtimeCancelRequested: not a boolean')
  return [...problems, ...addressedTurnProblems(value.turn, 'cancel.turn')]
}

export function addressedTurnPageProblems(value: unknown): Problem[] {
  if (!isRecord(value)) return ['page: not an object']
  const problems: Problem[] = []
  exactKeys(value, ['nextAfter', 'turns'], 'page', problems)
  if (!isNullableString(value.nextAfter)) problems.push('page.nextAfter: not string or null')
  if (!Array.isArray(value.turns)) problems.push('page.turns: not an array')
  else
    value.turns.forEach((turn, index) =>
      problems.push(...addressedTurnProblems(turn, `page.turns[${index}]`))
    )
  return problems
}

/** One encoded example per response of the family, as the server writes it today. */
export const addressedTurnFixtures = {
  created: {
    created: true,
    dispatch: 'admitted',
    turn: {
      id: 'turn_1',
      causalId: 'turn:msg_1:agent_1:1',
      channelId: 'chan_1',
      triggerMessageId: 'msg_1',
      agentId: 'agent_1',
      addressedLabel: 'ws_1:agent_1',
      addresserUserId: 'usr_1',
      dispatchRevision: 1,
      parentTurnId: null,
      depth: 0,
      budget: { maxDepth: 2, maxTurns: 8 },
      state: 'dispatching',
      dispatched: true,
      leadTurnIntentId: 'intent_1',
      responseMessageId: null,
      createdAt: '2026-11-22T00:00:00.000Z',
      updatedAt: '2026-11-22T00:00:00.000Z',
    },
  },
  cancelled: {
    runtimeCancelRequested: false,
    turn: {
      id: 'turn_1',
      causalId: 'turn:msg_1:agent_1:1',
      channelId: 'chan_1',
      triggerMessageId: 'msg_1',
      agentId: 'agent_1',
      addressedLabel: 'ws_1:agent_1',
      addresserUserId: 'usr_1',
      dispatchRevision: 1,
      parentTurnId: null,
      depth: 0,
      budget: { maxDepth: 2, maxTurns: 8 },
      state: 'cancelled',
      dispatched: false,
      leadTurnIntentId: null,
      responseMessageId: null,
      createdAt: '2026-11-22T00:00:00.000Z',
      updatedAt: '2026-11-22T00:00:01.000Z',
    },
  },
  page: { nextAfter: null, turns: [] },
} as const

/** The same fixtures, typed with the client's own response types (adea#286 C2). */
export const addressedTurnClientTyped = {
  created: addressedTurnFixtures.created satisfies ApiAddressedTurnResponse,
  cancelled: addressedTurnFixtures.cancelled satisfies ApiAddressedTurnCancelResponse,
  page: addressedTurnFixtures.page satisfies ApiAddressedTurnPage,
}
