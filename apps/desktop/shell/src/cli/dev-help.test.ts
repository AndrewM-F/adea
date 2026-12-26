import { expect, test } from 'bun:test'
import { runDevControlCli } from './dev-control'

test('dev help aliases print the same usage without consulting the control socket', async () => {
  const output: string[] = []
  const errors: string[] = []
  const io = {
    out: (line: string) => output.push(line),
    err: (line: string) => errors.push(line),
    get environment(): never {
      throw new Error('help should not read the socket configuration')
    },
  }
  for (const args of [[], ['help'], ['-h'], ['--help']]) {
    expect(await runDevControlCli(args, io)).toBe(0)
  }
  expect(output).toHaveLength(4)
  expect(output[0]).toContain('Usage:')
  expect(new Set(output).size).toBe(1)
  expect(errors).toEqual([])
})
