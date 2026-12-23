import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { resolve as resolvePath } from 'node:path'
import { Effect, Result } from 'effect'
import {
  HostOperationFailure,
  hostNative,
  hostSync,
  runHostEffect,
} from '../tooling/host-effect.ts'

const image =
  'mcr.microsoft.com/playwright:v1.66.0-noble@sha256:34fd38488e4367bb217f88795119f8f07eb2822ee8684d7f24d3430945319bbe'
const root = resolvePath(import.meta.dirname, '../..')

/** How long a command may run, how long it gets to leave, and the signal that interrupts it. */
export interface RunOptions {
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  readonly killGraceMs?: number
}

/** Runs one command: the real one spawns a child, a test supplies its own. */
export type CommandRunner = (
  command: string,
  args: string[],
  options?: RunOptions
) => Promise<unknown>

/** The browser server a run owns, and the way to remove it. */
export interface BrowserServer {
  readonly endpoint: string
  readonly close: () => Promise<unknown>
}

/** Waits until the browser server answers at its endpoint. */
export type ReadyProbe = (endpoint: string, signal?: AbortSignal) => Promise<void>

/** Runs one bounded command with the terminal inherited; interruption stops it and waits. */
export function runEffect(
  command: string,
  args: string[],
  { signal, timeoutMs = 30_000, killGraceMs = 2_000 }: RunOptions = {}
): Effect.Effect<void, HostOperationFailure> {
  return Effect.callback<void, HostOperationFailure>((resume) => {
    if (signal?.aborted)
      return resume(Effect.fail(new HostOperationFailure(new Error(`${command} interrupted`))))
    const child = spawn(command, args, { stdio: 'inherit' })
    let reason: Error | undefined
    let settled = false
    let afterSettle: (() => void) | undefined
    let killTimer: ReturnType<typeof setTimeout> | undefined
    let reapTimer: ReturnType<typeof setTimeout> | undefined
    const finish = (error?: unknown) => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      clearTimeout(killTimer)
      clearTimeout(reapTimer)
      signal?.removeEventListener('abort', interrupt)
      afterSettle?.()
      resume(error ? Effect.fail(new HostOperationFailure(error)) : Effect.void)
    }
    const stop = (message: string) => {
      if (reason) return
      reason = new Error(message)
      child.kill('SIGTERM')
      killTimer = setTimeout(() => {
        child.kill('SIGKILL')
        reapTimer = setTimeout(
          () => finish(new Error(`${message}; process exit not confirmed`)),
          killGraceMs
        )
      }, killGraceMs)
    }
    const interrupt = () => stop(`${command} interrupted`)
    const deadline = setTimeout(() => stop(`${command} timed out`), timeoutMs)
    signal?.addEventListener('abort', interrupt, { once: true })
    if (signal?.aborted) interrupt()
    child.once('error', (error) => finish(error))
    child.once('close', (status, childSignal) => {
      if (reason) finish(reason)
      else if (status === 0) finish()
      else finish(new Error(`${command} failed: ${status === null ? childSignal : status}`))
    })
    // An interrupted run stops its child the same bounded way and waits for the outcome.
    return Effect.callback<void>((done) => {
      if (settled) return done(Effect.void)
      afterSettle = () => done(Effect.void)
      interrupt()
    })
  })
}

export function run(command: string, args: string[], options: RunOptions = {}): Promise<void> {
  return runHostEffect(runEffect(command, args, options))
}

/** A loopback port that was free a moment ago; the probe server is always closed again. */
const freePort = Effect.scoped(
  Effect.gen(function* () {
    const server = yield* Effect.acquireRelease(
      hostSync(() => createServer()),
      (probe) =>
        hostNative(
          () =>
            new Promise<void>((resolve) => {
              if (!probe.listening) return resolve()
              probe.close(() => resolve())
            })
        ).pipe(Effect.ignore)
    )
    yield* hostNative(
      () =>
        new Promise<void>((resolve, reject) => {
          server.once('error', reject)
          server.listen(0, '127.0.0.1', () => resolve())
        })
    )
    const address = server.address()
    if (!address || typeof address === 'string')
      return yield* Effect.fail(new HostOperationFailure(new Error('No browser server port')))
    yield* hostNative(
      () =>
        new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve()))
        )
    )
    return address.port
  })
)

const readyEffect = (endpoint: string, signal?: AbortSignal) =>
  Effect.gen(function* () {
    const { chromium } = yield* hostNative(() => import('@playwright/test'))
    const deadline = Date.now() + 60_000
    while (Date.now() < deadline) {
      if (signal?.aborted)
        return yield* Effect.fail(
          new HostOperationFailure(new Error('Browser startup interrupted'))
        )
      const connected = yield* hostNative(async () => {
        const browser = await chromium.connect(endpoint, { timeout: 1000 })
        await browser.close()
      }).pipe(Effect.result)
      if (Result.isSuccess(connected)) return
      yield* Effect.sleep(200)
    }
    return yield* Effect.fail(
      new HostOperationFailure(new Error('Playwright server did not start'))
    )
  })

function ready(endpoint: string, signal?: AbortSignal): Promise<void> {
  return runHostEffect(readyEffect(endpoint, signal))
}

// Startup failure must not hide a failure to remove the owned container.
export const failAfterCleanupEffect = (
  error: unknown,
  name: string,
  runCommand: CommandRunner = run
): Effect.Effect<never, HostOperationFailure> =>
  hostNative(() => runCommand('docker', ['rm', '-f', name])).pipe(
    Effect.catch(({ original: cleanupError }) =>
      Effect.fail(
        new HostOperationFailure(
          new AggregateError(
            [error, cleanupError],
            'Browser startup failed and cleanup was not confirmed',
            { cause: cleanupError }
          )
        )
      )
    ),
    Effect.flatMap(() => Effect.fail(new HostOperationFailure(error)))
  )

// Startup failure must not hide a failure to remove the owned container.
export function failAfterCleanup(
  error: unknown,
  name: string,
  runCommand: CommandRunner = run
): Promise<never> {
  return runHostEffect(failAfterCleanupEffect(error, name, runCommand))
}

export const startBrowserServerEffect = (
  signal: AbortSignal | undefined,
  runCommand: CommandRunner = run,
  waitUntilReady: ReadyProbe = ready
): Effect.Effect<BrowserServer, HostOperationFailure> =>
  Effect.gen(function* () {
    const installed = yield* hostNative(
      async () =>
        JSON.parse(
          await readFile(resolvePath(root, 'node_modules/@playwright/test/package.json'), 'utf8')
        ) as { version?: string }
    )
    if (installed.version !== '1.66.0')
      return yield* Effect.fail(
        new HostOperationFailure(
          new Error(`Playwright image version does not match ${installed.version}`)
        )
      )
    if (signal?.aborted)
      return yield* Effect.fail(new HostOperationFailure(new Error('Browser startup interrupted')))
    const port = yield* freePort
    const id = randomUUID()
    const name = `adea-e2e-browser-${id}`
    const endpoint = `ws://127.0.0.1:${port}/${id}`
    return yield* Effect.gen(function* () {
      yield* hostNative(() =>
        runCommand(
          'docker',
          [
            'run',
            '-d',
            '--rm',
            '--init',
            '--name',
            name,
            '--network',
            'host',
            '--mount',
            `type=bind,source=${resolvePath(root, 'node_modules')},target=/workspace/node_modules,readonly`,
            '--workdir',
            '/workspace',
            image,
            'node',
            'node_modules/@playwright/test/cli.js',
            'run-server',
            // Preserve each test's launchOptions (including renderer flags). The
            // server listens only on an unguessable loopback path in this runner;
            // it has no Docker socket or writable workspace mount.
            '--unsafe',
            '--host',
            '127.0.0.1',
            '--port',
            String(port),
            '--path',
            `/${id}`,
          ],
          { signal, timeoutMs: 180_000 }
        )
      )
      yield* hostNative(() => waitUntilReady(endpoint, signal))
      return { endpoint, close: () => runCommand('docker', ['rm', '-f', name]) }
    }).pipe(
      // A cancelled docker client may have created the named container before
      // reporting failure. Remove only this invocation's unique container.
      Effect.catch(({ original }) => failAfterCleanupEffect(original, name, runCommand)),
      // An interrupted start removes the same container before it gives way.
      Effect.onInterrupt(() =>
        hostNative(() => runCommand('docker', ['rm', '-f', name])).pipe(Effect.ignore)
      )
    )
  })

export function startBrowserServer(
  signal: AbortSignal | undefined,
  runCommand: CommandRunner = run,
  waitUntilReady: ReadyProbe = ready
): Promise<BrowserServer> {
  return runHostEffect(startBrowserServerEffect(signal, runCommand, waitUntilReady))
}
