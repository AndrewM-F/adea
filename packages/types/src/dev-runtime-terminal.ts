import type { DevReply, DevRuntimePage, TerminalRecord } from './dev-runtime'
import { decodeError } from './dev-runtime-decoding-common'
import {
  decodeScope,
  exactKeys,
  fail,
  finiteNumber,
  integerValue,
  literal,
  record,
  stringValue,
  timestamp,
  uint64String,
  uuidPattern,
} from './dev-runtime-validation-internal'

export function decodeTerminalRecordAt(value: unknown, path: string): TerminalRecord {
  const item = record(value, path)
  exactKeys(
    item,
    [
      'id',
      'scope',
      'runtimeSessionId',
      'worktreeId',
      'sidecarId',
      'processRecordId',
      'state',
      'health',
      'lastSeq',
      'generation',
    ],
    ['shellProfileId', 'agentStatus'],
    path
  )
  if (!uuidPattern.test(stringValue(item.id, `${path}.id`)))
    fail(`${path}.id`, 'expected lowercase UUID')
  decodeScope(item.scope, `${path}.scope`)
  if (!uuidPattern.test(stringValue(item.runtimeSessionId, `${path}.runtimeSessionId`)))
    fail(`${path}.runtimeSessionId`, 'expected lowercase UUID')
  if (!uuidPattern.test(stringValue(item.worktreeId, `${path}.worktreeId`)))
    fail(`${path}.worktreeId`, 'expected lowercase UUID')
  stringValue(item.sidecarId, `${path}.sidecarId`, 1, 128)
  stringValue(item.processRecordId, `${path}.processRecordId`, 1, 128)
  literal(item.state, ['creating', 'running', 'detached', 'terminating', 'exited'], `${path}.state`)
  literal(item.health, ['healthy', 'degraded', 'replay_required', 'faulted'], `${path}.health`)
  uint64String(item.lastSeq, `${path}.lastSeq`)
  integerValue(item.generation, `${path}.generation`, 0)
  if (
    item.shellProfileId !== undefined &&
    !uuidPattern.test(stringValue(item.shellProfileId, `${path}.shellProfileId`))
  )
    fail(`${path}.shellProfileId`, 'expected lowercase UUID')
  if (item.agentStatus !== undefined) {
    const status = record(item.agentStatus, `${path}.agentStatus`)
    exactKeys(status, ['state'], ['kind', 'message', 'app'], `${path}.agentStatus`)
    literal(
      status.state,
      ['idle', 'working', 'done', 'blocked', 'error'],
      `${path}.agentStatus.state`
    )
    if (status.kind !== undefined)
      literal(status.kind, ['permission', 'question', 'auth'], `${path}.agentStatus.kind`)
    if (status.message !== undefined)
      stringValue(status.message, `${path}.agentStatus.message`, 1, 200)
    if (status.app !== undefined) stringValue(status.app, `${path}.agentStatus.app`, 1, 64)
  }
  return value as TerminalRecord
}

export function decodeTerminalRecord(value: unknown): TerminalRecord {
  return decodeTerminalRecordAt(value, 'terminalRecord')
}

export function decodeDeviceGesture(value: unknown, path: string): unknown {
  const item = record(value, path)
  const kind = literal(item.kind, ['tap', 'swipe', 'key', 'text'], `${path}.kind`)
  if (kind === 'tap') {
    exactKeys(item, ['kind', 'x', 'y'], [], path)
    finiteNumber(item.x, `${path}.x`, 0, 1)
    finiteNumber(item.y, `${path}.y`, 0, 1)
    return value
  }
  if (kind === 'swipe') {
    exactKeys(item, ['kind', 'fromX', 'fromY', 'toX', 'toY', 'durationMs'], [], path)
    for (const key of ['fromX', 'fromY', 'toX', 'toY'] as const)
      finiteNumber(item[key], `${path}.${key}`, 0, 1)
    integerValue(item.durationMs, `${path}.durationMs`, 10, 10_000)
    return value
  }
  if (kind === 'key') {
    exactKeys(item, ['kind', 'code', 'action'], [], path)
    stringValue(item.code, `${path}.code`, 1, 128)
    literal(item.action, ['down', 'up'], `${path}.action`)
    return value
  }
  exactKeys(item, ['kind', 'text'], [], path)
  stringValue(item.text, `${path}.text`, 0, 4096)
  return value
}

export function decodeDevRuntimePage(
  decodeItem: (value: unknown, path: string) => unknown,
  value: unknown,
  path = 'page'
): DevRuntimePage<unknown> {
  const item = record(value, path)
  exactKeys(item, ['items', 'observedAt'], ['nextCursor'], path)
  if (!Array.isArray(item.items)) fail(`${path}.items`, 'expected array')
  if (item.items.length > 500) fail(`${path}.items`, 'page exceeds 500 items')
  item.items.forEach((entry, index) => decodeItem(entry, `${path}.items[${index}]`))
  timestamp(item.observedAt, `${path}.observedAt`)
  if (item.nextCursor !== undefined) stringValue(item.nextCursor, `${path}.nextCursor`, 1, 512)
  return value as DevRuntimePage<unknown>
}

/** Canonical reply decoder narrowed to the terminal-list operation. */
export function decodeTerminalListReply(value: unknown): DevReply {
  const item = record(value, 'reply')
  if (item.schemaVersion !== 1) fail('reply.schemaVersion', 'expected 1')
  if (item.operation !== 'dev.terminal.list') fail('reply.operation', 'unknown operation')
  if (!uuidPattern.test(stringValue(item.requestId, 'reply.requestId')))
    fail('reply.requestId', 'expected lowercase UUID')
  if (item.ok === true) {
    exactKeys(
      item,
      ['schemaVersion', 'operation', 'requestId', 'ok', 'value', 'observedAt'],
      [],
      'reply'
    )
    timestamp(item.observedAt, 'reply.observedAt')
    decodeDevRuntimePage(decodeTerminalRecord, item.value)
  } else if (item.ok === false) {
    exactKeys(item, ['schemaVersion', 'operation', 'requestId', 'ok', 'error'], [], 'reply')
    decodeError(item.error)
  } else fail('reply.ok', 'expected boolean')
  return value as DevReply
}
