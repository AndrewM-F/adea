import { expect, test } from 'bun:test'

import {
  decodeScope,
  exactKeys,
  finiteNumber,
  integerValue,
  literal,
  record,
  stringValue,
  timestamp,
  uint64String,
} from '../src/dev-runtime-validation-internal'

const uuid = '00000000-0000-4000-8000-000000000001'

test('decodes a scoped record without accepting missing or foreign keys', () => {
  const scope = { accountId: uuid, workspaceId: uuid, runtimeNodeId: uuid }
  expect(decodeScope(scope)).toBe(scope)
  expect(() => decodeScope({ ...scope, accountId: 'legacy' })).toThrow('scope.accountId')
  expect(() => decodeScope({ accountId: uuid })).toThrow('scope.workspaceId: required')
  expect(() => decodeScope({ ...scope, peerId: uuid })).toThrow('scope.peerId: unknown key')
  expect(() => record([], 'frame')).toThrow('frame: expected object')
  expect(() => record(new Date(), 'frame')).toThrow('frame: expected object')
  expect(() => exactKeys({ b: 1 }, ['a'], ['b'], 'frame')).toThrow('frame.a: required')
})

test('decodes bounded scalars without coercion', () => {
  expect(stringValue('ok', 'text', 1, 2)).toBe('ok')
  expect(() => stringValue('', 'text', 1, 2)).toThrow('text: expected string')
  expect(integerValue(2, 'count', 0, 2)).toBe(2)
  expect(() => integerValue(1.5, 'count', 0, 2)).toThrow('count: expected integer')
  expect(finiteNumber(0.5, 'ratio', 0, 1)).toBe(0.5)
  expect(() => finiteNumber(Infinity, 'ratio')).toThrow('ratio: expected finite number')
  expect(literal('open', ['open', 'closed'], 'phase')).toBe('open')
  expect(() => literal('pending', ['open', 'closed'], 'phase')).toThrow('phase: expected')
})

test('requires canonical UTC timestamps and unsigned sequence strings', () => {
  expect(timestamp('2026-02-28T09:00:00.123Z', 'time')).toBe('2026-02-28T09:00:00.123Z')
  expect(() => timestamp('2026-02-30T09:00:00Z', 'time')).toThrow('time: expected UTC timestamp')
  expect(uint64String('18446744073709551615', 'sequence')).toBe('18446744073709551615')
  expect(() => uint64String('18446744073709551616', 'sequence')).toThrow('canonical uint64')
  expect(() => uint64String('01', 'sequence')).toThrow('canonical uint64')
})
