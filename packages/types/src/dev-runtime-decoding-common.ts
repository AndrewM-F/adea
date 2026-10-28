import type { DevStreamGrant } from './dev-runtime'
import { devErrorCodes, type DevError } from './dev-runtime-errors'
import {
  exactKeys,
  fail,
  integerValue,
  literal,
  record,
  stringValue,
  timestamp,
} from './dev-runtime-validation-internal'

export function decodeError(value: unknown, path = 'error'): DevError {
  const item = record(value, path)
  exactKeys(
    item,
    ['code', 'retryable', 'message'],
    ['remediation', 'currentVersion', 'observedAt'],
    path
  )
  literal(item.code, devErrorCodes, `${path}.code`)
  if (typeof item.retryable !== 'boolean') fail(`${path}.retryable`, 'expected boolean')
  stringValue(item.message, `${path}.message`, 1, 4096)
  if (item.currentVersion !== undefined)
    integerValue(item.currentVersion, `${path}.currentVersion`, 0)
  if (item.observedAt !== undefined) timestamp(item.observedAt, `${path}.observedAt`)
  if (item.remediation !== undefined) {
    const remediation = record(item.remediation, `${path}.remediation`)
    exactKeys(remediation, ['action'], ['parameters'], `${path}.remediation`)
    stringValue(remediation.action, `${path}.remediation.action`, 1, 128)
    if (remediation.parameters !== undefined) {
      const parameters = record(remediation.parameters, `${path}.remediation.parameters`)
      for (const [key, entry] of Object.entries(parameters)) {
        stringValue(key, `${path}.remediation.parameters key`, 1, 128)
        stringValue(entry, `${path}.remediation.parameters.${key}`, 0, 4096)
      }
    }
  }
  return value as DevError
}

export function base64url(value: unknown, path: string, min: number, max: number): string {
  const text = stringValue(value, path, min, max)
  if (!/^[A-Za-z0-9_-]+$/.test(text)) fail(path, 'expected unpadded base64url')
  return text
}

export function resourceBinding(value: unknown, path: string): DevStreamGrant['resource'] {
  const item = record(value, path)
  exactKeys(item, ['kind', 'id', 'generation'], [], path)
  stringValue(item.kind, `${path}.kind`, 1, 64)
  stringValue(item.id, `${path}.id`, 1, 256)
  integerValue(item.generation, `${path}.generation`, 0)
  return value as DevStreamGrant['resource']
}
