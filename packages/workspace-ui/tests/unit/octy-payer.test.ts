import { afterEach, expect, test } from 'bun:test'
import { flush } from 'solid-js'
import { octyDefaultPayer, setOctyDefaultPayer } from '../../src/octy-payer'

afterEach(() => globalThis.localStorage?.clear())

test('the default payer is any until picked, kept per workspace, and cleared back to any', () => {
  expect(octyDefaultPayer('ws-1')).toBeUndefined()
  setOctyDefaultPayer('ws-1', 'byo_api')
  flush()
  expect(octyDefaultPayer('ws-1')).toBe('byo_api')
  expect(octyDefaultPayer('ws-2')).toBeUndefined()
  if (globalThis.localStorage)
    expect(globalThis.localStorage.getItem('adea.octy-payer.ws-1')).toBe('byo_api')
  setOctyDefaultPayer('ws-1', undefined)
  flush()
  expect(octyDefaultPayer('ws-1')).toBeUndefined()
  if (globalThis.localStorage)
    expect(globalThis.localStorage.getItem('adea.octy-payer.ws-1')).toBeNull()
})

test('a stored value that is not a payer reads as any payer', () => {
  globalThis.localStorage?.setItem('adea.octy-payer.ws-3', 'someone_else')
  expect(octyDefaultPayer('ws-3')).toBeUndefined()
})
