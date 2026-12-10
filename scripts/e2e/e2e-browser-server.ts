import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { resolve as resolvePath } from 'node:path'

const image =
  'mcr.microsoft.com/playwright:v1.65.2-noble@sha256:d25b33f3d4d72b7cdc149823ebe8ced8df5d9cd2ceb543cfc92e1bfac071d2e5'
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

export function run(
  command: string,
  args: string[],
  { signal, timeoutMs = 30_000, killGraceMs = 2_000 }: RunOptions = {}
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error(`${command} interrupted`))
    const child = spawn(command, args, { stdio: 'inherit' })
    let reason: Error | undefined
    let killTimer: ReturnType<typeof setTimeout> | undefined
    let reapTimer: ReturnType<typeof setTimeout> | undefined
    const finish = (error?: unknown) => {
      clearTimeout(deadline)
      clearTimeout(killTimer)
      clearTimeout(reapTimer)
      signal?.removeEventListener('abort', interrupt)
      if (error) reject(error)
      else resolve()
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
  })
}

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No browser server port')
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve()))
  )
  return address.port
}

async function ready(endpoint: string, signal?: AbortSignal): Promise<void> {
  const { chromium } = await import('@playwright/test')
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('Browser startup interrupted')
    try {
      const browser = await chromium.connect(endpoint, { timeout: 1000 })
      await browser.close()
      return
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
  }
  throw new Error('Playwright server did not start')
}

// Startup failure must not hide a failure to remove the owned container.
export async function failAfterCleanup(
  error: unknown,
  name: string,
  runCommand: CommandRunner = run
): Promise<never> {
  try {
    await runCommand('docker', ['rm', '-f', name])
  } catch (cleanupError) {
    throw new AggregateError(
      [error, cleanupError],
      'Browser startup failed and cleanup was not confirmed',
      { cause: cleanupError }
    )
  }
  throw error
}

export async function startBrowserServer(
  signal: AbortSignal | undefined,
  runCommand: CommandRunner = run,
  waitUntilReady: ReadyProbe = ready
): Promise<BrowserServer> {
  const installed = JSON.parse(
    await readFile(resolvePath(root, 'node_modules/@playwright/test/package.json'), 'utf8')
  ) as { version?: string }
  if (installed.version !== '1.65.2')
    throw new Error(`Playwright image version does not match ${installed.version}`)
  if (signal?.aborted) throw new Error('Browser startup interrupted')
  const port = await freePort()
  const id = randomUUID()
  const name = `adea-e2e-browser-${id}`
  const endpoint = `ws://127.0.0.1:${port}/${id}`
  try {
    await runCommand(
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
    await waitUntilReady(endpoint, signal)
    return { endpoint, close: () => runCommand('docker', ['rm', '-f', name]) }
  } catch (error) {
    // A cancelled docker client may have created the named container before
    // reporting failure. Remove only this invocation's unique container.
    return await failAfterCleanup(error, name, runCommand)
  }
}
