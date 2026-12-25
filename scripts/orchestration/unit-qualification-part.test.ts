import { expect, test } from 'bun:test'
import {
  type QualificationPart,
  qualificationPart,
  runQualificationLane,
} from './unit-qualification.ts'

function started(part: QualificationPart | undefined, failing?: string) {
  const calls: string[] = []
  const lines: string[] = []
  const code = runQualificationLane({
    suites: [
      { name: 'orch:a:test', report: 'unit-a.xml', workspace: 'packages/a' },
      { name: 'orch:b:test', report: 'unit-b.xml', workspace: 'packages/b' },
    ],
    part,
    run: (_command: string, args: string[]) => {
      calls.push(args.at(-1)!)
      return args.at(-1) === failing ? 1 : 0
    },
    log: { log: (line: string) => lines.push(line), error: (line: string) => lines.push(line) },
  })
  return { calls, code, lines }
}

test('the two halves of the lane start exactly what the whole lane starts', () => {
  const whole = started(undefined).calls
  expect(whole).toEqual(['orch:a:test', 'orch:b:test', 'orch:build', 'test:coverage'])
  expect(started('all').calls).toEqual(whole)
  expect(started('suites').calls).toEqual(['orch:a:test', 'orch:b:test'])
  expect(started('coverage').calls).toEqual(['orch:build', 'test:coverage'])
  expect([...started('suites').calls, ...started('coverage').calls]).toEqual(whole)
})

test('each half fails on its own failure', () => {
  expect(started('suites', 'orch:b:test').code).toBe(1)
  expect(started('coverage', 'test:coverage').code).toBe(1)
  expect(started('coverage', 'orch:build').code).toBe(1)
  expect(started('suites').code).toBe(0)
  expect(started('coverage').code).toBe(0)
})

test('an unknown half is refused instead of running nothing', () => {
  expect(qualificationPart(undefined)).toBe('all')
  expect(qualificationPart('')).toBe('all')
  expect(qualificationPart('suites')).toBe('suites')
  expect(qualificationPart('coverage')).toBe('coverage')
  expect(() => qualificationPart('suite')).toThrow('ADEA_UNIT_PART')
})
