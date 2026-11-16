import type { DevStreamGrant, DevStreamAttach, DevStreamFrame } from './dev-runtime'
import { devStreamProtocolDefinitions } from './dev-runtime-registry'
import { decodeDevStreamControlFrame } from './dev-runtime-control'
import { decodeDevStreamVideoFrame } from './dev-runtime-video'
import { base64url, decodeError, resourceBinding } from './dev-runtime-decoding-common'
import { decodeDeviceGesture } from './dev-runtime-terminal'
import {
  decodeScope,
  exactKeys,
  fail,
  integerValue,
  literal,
  record,
  stringValue,
  timestamp,
  uint64String,
  uuidPattern,
} from './dev-runtime-validation-internal'

export function decodeDevStreamGrant(value: unknown): DevStreamGrant {
  const item = record(value, 'stream grant')
  exactKeys(
    item,
    [
      'schemaVersion',
      'grantId',
      'protocol',
      'channelId',
      'scope',
      'resource',
      'direction',
      'fromSequence',
      'expiresAt',
      'maxFrameBytes',
    ],
    [],
    'stream grant'
  )
  if (item.schemaVersion !== 1) fail('stream grant.schemaVersion', 'expected 1')
  if (!uuidPattern.test(stringValue(item.grantId, 'stream grant.grantId')))
    fail('stream grant.grantId', 'expected lowercase UUID')
  if (
    typeof item.protocol !== 'string' ||
    !Object.hasOwn(devStreamProtocolDefinitions, item.protocol)
  )
    fail('stream grant.protocol', 'unknown protocol')
  if (!uuidPattern.test(stringValue(item.channelId, 'stream grant.channelId')))
    fail('stream grant.channelId', 'expected lowercase UUID')
  decodeScope(item.scope, 'stream grant.scope')
  resourceBinding(item.resource, 'stream grant.resource')
  literal(item.direction, ['read', 'write'], 'stream grant.direction')
  uint64String(item.fromSequence, 'stream grant.fromSequence')
  timestamp(item.expiresAt, 'stream grant.expiresAt')
  integerValue(item.maxFrameBytes, 'stream grant.maxFrameBytes', 1, 67_108_864)
  return value as DevStreamGrant
}

export function decodeDevStreamAttach(value: unknown): DevStreamAttach {
  const item = record(value, 'stream attach')
  exactKeys(
    item,
    ['schemaVersion', 'grantId', 'requestId', 'nonce', 'fromSequence', 'proof'],
    [],
    'stream attach'
  )
  if (item.schemaVersion !== 1) fail('stream attach.schemaVersion', 'expected 1')
  for (const key of ['grantId', 'requestId'] as const)
    if (!uuidPattern.test(stringValue(item[key], `stream attach.${key}`)))
      fail(`stream attach.${key}`, 'expected lowercase UUID')
  base64url(item.nonce, 'stream attach.nonce', 22, 256)
  uint64String(item.fromSequence, 'stream attach.fromSequence')
  base64url(item.proof, 'stream attach.proof', 43, 512)
  return value as DevStreamAttach
}

export function decodeDevStreamFrame(value: unknown): DevStreamFrame {
  const item = record(value, 'stream frame')
  const type = item.type
  if (typeof type !== 'string') fail('stream frame.type', 'expected string')
  if (type === 'opened') {
    exactKeys(item, ['type', 'protocol', 'generation', 'nextSequence'], [], 'stream frame')
    if (
      typeof item.protocol !== 'string' ||
      !Object.hasOwn(devStreamProtocolDefinitions, item.protocol)
    )
      fail('stream frame.protocol', 'unknown protocol')
    integerValue(item.generation, 'stream frame.generation', 0)
    uint64String(item.nextSequence, 'stream frame.nextSequence')
    return value as DevStreamFrame
  }
  if (type === 'data') {
    exactKeys(item, ['type', 'sequence', 'bytes'], [], 'stream frame')
    uint64String(item.sequence, 'stream frame.sequence')
    if (!(item.bytes instanceof Uint8Array)) fail('stream frame.bytes', 'expected Uint8Array')
    return value as DevStreamFrame
  }
  if (type === 'video') {
    return decodeDevStreamVideoFrame(value)
  }
  if (type === 'input') {
    exactKeys(item, ['type', 'sequence', 'generation', 'bytes'], [], 'stream frame')
    uint64String(item.sequence, 'stream frame.sequence')
    integerValue(item.generation, 'stream frame.generation', 0)
    if (!(item.bytes instanceof Uint8Array)) fail('stream frame.bytes', 'expected Uint8Array')
    return value as DevStreamFrame
  }
  if (type === 'gesture') {
    exactKeys(item, ['type', 'sequence', 'generation', 'gesture'], [], 'stream frame')
    uint64String(item.sequence, 'stream frame.sequence')
    integerValue(item.generation, 'stream frame.generation', 0)
    decodeDeviceGesture(item.gesture, 'stream frame.gesture')
    return value as DevStreamFrame
  }
  if (type === 'resize') {
    exactKeys(item, ['type', 'sequence', 'generation', 'cols', 'rows'], [], 'stream frame')
    uint64String(item.sequence, 'stream frame.sequence')
    integerValue(item.generation, 'stream frame.generation', 0)
    integerValue(item.cols, 'stream frame.cols', 1, 1000)
    integerValue(item.rows, 'stream frame.rows', 1, 1000)
    return value as DevStreamFrame
  }
  if (type === 'ack') {
    exactKeys(item, ['type', 'throughSequence', 'availableCreditBytes'], [], 'stream frame')
    uint64String(item.throughSequence, 'stream frame.throughSequence')
    integerValue(item.availableCreditBytes, 'stream frame.availableCreditBytes', 0)
    return value as DevStreamFrame
  }
  if (type === 'heartbeat' || type === 'resync') return decodeDevStreamControlFrame(value)
  if (type === 'error') {
    exactKeys(item, ['type', 'error'], [], 'stream frame')
    decodeError(item.error)
    return value as DevStreamFrame
  }
  if (type === 'close') {
    exactKeys(item, ['type', 'code'], ['reason'], 'stream frame')
    literal(
      item.code,
      ['normal', 'expired', 'revoked', 'stale_generation', 'backpressure', 'incompatible'],
      'stream frame.close'
    )
    if (item.reason !== undefined) stringValue(item.reason, 'stream frame.reason', 0, 256)
    return value as DevStreamFrame
  }
  fail('stream frame.type', 'unknown frame type')
}
