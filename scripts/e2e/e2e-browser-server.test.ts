import { expect, test } from 'bun:test'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { failAfterCleanup, run, startBrowserServer, type RunOptions } from './e2e-browser-server.ts'

test('startup failure removes only the named browser and remains a failure', async () => {
  const startup = new Error('startup failed')
  const calls: unknown[] = []
  const result = await failAfterCleanup(startup, 'owned-browser', async (...args: unknown[]) => {
    calls.push(args)
  }).catch((error: unknown) => error)
  expect(calls).toEqual([['docker', ['rm', '-f', 'owned-browser']]])
  expect(result).toBe(startup)
})

test('startup failure retains an unconfirmed cleanup failure', async () => {
  const startup = new Error('startup failed')
  const cleanup = new Error('docker unavailable')
  const result = (await failAfterCleanup(startup, 'owned-browser', async () => {
    throw cleanup
  }).catch((error: unknown) => error)) as AggregateError
  expect(result).toBeInstanceOf(AggregateError)
  expect(result.errors).toEqual([startup, cleanup])
})

test('successful startup returns an endpoint and closes its own container', async () => {
  const calls: string[][] = []
  let readyEndpoint = ''
  const server = await startBrowserServer(
    undefined,
    async (_command: string, args: string[]) => {
      calls.push(args)
    },
    async (endpoint: string) => {
      readyEndpoint = endpoint
    }
  )
  expect(server.endpoint).toBe(readyEndpoint)
  await server.close()
  const name = calls[0][calls[0].indexOf('--name') + 1]
  expect(calls[1]).toEqual(['rm', '-f', name])
})

test('bounded commands report failure and timeouts', async () => {
  await expect(run(process.execPath, ['-e', 'process.exit(2)'])).rejects.toThrow('failed: 2')
  await expect(
    run(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      timeoutMs: 30,
      killGraceMs: 100,
    })
  ).rejects.toThrow('timed out')
  const controller = new AbortController()
  controller.abort()
  await expect(run(process.execPath, [], { signal: controller.signal })).rejects.toThrow(
    'interrupted'
  )
})

test('interrupting a pending docker run stops its process and removes its named container', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'adea-browser-abort-'))
  const marker = join(directory, 'started')
  const controller = new AbortController()
  const calls: string[][] = []
  let started!: () => void
  const pending = new Promise<void>((resolve) => {
    started = resolve
  })
  const server = startBrowserServer(
    controller.signal,
    async (_command: string, args: string[], options: RunOptions = {}) => {
      calls.push(args)
      if (args[0] === 'run') {
        const child = run(
          process.execPath,
          [join(import.meta.dir, 'fixtures/unresponsive-child.mjs'), marker],
          { ...options, killGraceMs: 100 }
        )
        while (!(await stat(marker).catch(() => false)))
          await new Promise((resolve) => setTimeout(resolve, 10))
        started()
        return child
      }
    }
  ).catch((error: unknown) => error)
  await pending
  controller.abort()
  const error = await server
  expect(error).toBeInstanceOf(Error)
  expect(calls).toHaveLength(2)
  const name = calls[0][calls[0].indexOf('--name') + 1]
  expect(name).toStartWith('adea-e2e-browser-')
  expect(calls[1]).toEqual(['rm', '-f', name])
  await rm(directory, { recursive: true, force: true })
})
