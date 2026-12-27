import { expect, jest, test } from 'bun:test'
import { CLI_VERSION, runCli, USAGE, waitForSignal } from './main'

function unexpectedInput(): never {
  throw new Error('local usage should not prompt or consult machine configuration')
}

async function invoke(...args: string[]) {
  const stdout: string[] = []
  const stderr: string[] = []
  const code = await runCli(args, {
    out: (line) => stdout.push(line),
    err: (line) => stderr.push(line),
    readLine: unexpectedInput,
    readSecret: unexpectedInput,
    get environment(): never {
      return unexpectedInput()
    },
    entryDir: '.',
  })
  return { code, stdout, stderr }
}

test('missing command prints usage but only explicit help succeeds', async () => {
  expect(await invoke()).toEqual({ code: 2, stdout: [USAGE], stderr: [] })
  for (const args of [['-h'], ['help'], ['serve', '--help']]) {
    expect(await invoke(...args)).toEqual({ code: 0, stdout: [USAGE], stderr: [] })
  }
})

test('version takes precedence over help and prints only the version', async () => {
  for (const args of [['version'], ['-h', '-v'], ['--version', '--help']]) {
    expect(await invoke(...args)).toEqual({ code: 0, stdout: [CLI_VERSION], stderr: [] })
  }
})

test('help advertises the version switch and identifies the same build it reports', async () => {
  const help = await invoke('--help')
  const version = await invoke('--version')
  expect(help).toEqual({ code: 0, stdout: [expect.any(String)], stderr: [] })
  expect(version).toEqual({ code: 0, stdout: [expect.any(String)], stderr: [] })

  const lines = help.stdout[0]!.split('\n')
  expect(lines.map((line) => line.trim())).toContain('adea --version')
  expect(version.stdout[0]).toMatch(/^\d+\.\d+\.\d+(?:-dev\.\d+)?$/)
  expect(lines[0]).toStartWith(`adea ${version.stdout[0]}:`)
})

test('invalid arguments report the diagnostic before usage on stderr', async () => {
  expect(await invoke('--version', '--port', '--help')).toEqual({
    code: 2,
    stdout: [],
    stderr: ['--port needs a value', USAGE],
  })
  expect(await invoke('status', 'now')).toEqual({
    code: 2,
    stdout: [],
    stderr: ['adea status: unexpected "now"', USAGE],
  })
})

for (const trigger of ['signal', 'request']) {
  test(`a stop by ${trigger} cancels polling and shuts down only once`, async () => {
    jest.useFakeTimers()
    try {
      let polls = 0
      let stops = 0
      let requested = false
      const signals = new Map<string, () => void>()
      const waiting = waitForSignal(
        {
          reconcile: async () => 'idle',
          refreshSession: async () => 'signed_out',
          stopRequested: () => {
            polls += 1
            return requested
          },
          stop: async () => {
            stops += 1
            return true
          },
        },
        (signal, listener) => signals.set(signal, listener)
      )
      await jest.advanceTimersByTimeAsync(1000)
      expect(polls).toBeGreaterThan(0)
      expect(stops).toBe(0)
      requested = true
      if (trigger === 'signal') signals.get('SIGTERM')!()
      else jest.advanceTimersByTime(1000)
      const pollsAtStop = polls
      await waiting
      signals.get('SIGINT')!()
      await jest.advanceTimersByTimeAsync(1000)
      expect(polls).toBe(pollsAtStop)
      expect(stops).toBe(1)
    } finally {
      jest.useRealTimers()
    }
  })
}
