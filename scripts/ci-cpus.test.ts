import { describe, expect, test } from 'bun:test'
import { ciCpus } from './ci-cpus.mjs'

const reported = () => 12

describe('ciCpus', () => {
  test('uses the job quota from ADEA_CI_CPUS', () => {
    expect(ciCpus({ ADEA_CI_CPUS: '2' }, reported)).toBe(2)
  })

  test('falls back to the reported CPU count when unset', () => {
    expect(ciCpus({}, reported)).toBe(12)
  })

  test('ignores values that are not a positive whole number', () => {
    for (const value of ['', '0', '-1', '1.5', 'two', '2x']) {
      expect(ciCpus({ ADEA_CI_CPUS: value }, reported)).toBe(12)
    }
  })

  test('never returns less than one worker', () => {
    expect(ciCpus({}, () => 0)).toBe(1)
  })
})
