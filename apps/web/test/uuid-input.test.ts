import { expect, test } from 'bun:test'
import { isUuidV1ToV5, isUuidV1ToV8 } from '../src/server/uuid-input'

test('UUID input validators keep the existing version ranges distinct', () => {
  const uuidV4 = '550e8400-e29b-41d4-a716-446655440000'
  const uuidV7 = '01890f3e-7c00-7abc-8def-0123456789ab'

  expect(isUuidV1ToV5(uuidV4)).toBe(true)
  expect(isUuidV1ToV8(uuidV4)).toBe(true)
  expect(isUuidV1ToV5(uuidV7)).toBe(false)
  expect(isUuidV1ToV8(uuidV7)).toBe(true)
  expect(isUuidV1ToV8('01890f3e-7c00-9abc-8def-0123456789ab')).toBe(false)
  expect(isUuidV1ToV8('550e8400-e29b-41d4-a716-44665544000z')).toBe(false)
  expect(isUuidV1ToV5(null)).toBe(false)
})
