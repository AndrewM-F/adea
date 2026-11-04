// Delivers a harness account's credential into one PTY child without it ever
// touching Herdr Core's argv, environment or state: Core persists a terminal's
// launch environment in its state directory, so a secret passed as `env` would
// be written to disk. Instead the child is a tiny launcher that reads the
// secret from an owner-only named pipe, exports it, and execs the harness; the
// secret travels only through the pipe and the child's own process memory. Windows has the same
// shape over a user-only named pipe (launch-credential-windows.ts).
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, openSync, closeSync, constants, rmSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'

import { prepareWindowsCredentialLaunch } from './launch-credential-windows'

const ENV_KEY = /^[A-Z][A-Z0-9_]{0,63}$/
// $1 is the pipe, $2 the key; what follows is the harness and its flags, run as given.
const LAUNCHER = 'IFS= read -r v < "$1" || exit 1; export "$2=$v"; unset v; shift 2; exec "$@"'
const DELIVERY_TIMEOUT_MS = 10_000

export type CredentialLaunch = Readonly<{
  /** The argv Core runs: the launcher, naming the pipe and the harness, never the secret. */
  argv: readonly string[]
  /** Writes the secret once; rejects if the launcher never reads it. */
  deliver(secret: string): Promise<void>
  /** Removes the pipe (idempotent). */
  discard(): void
}>

export async function prepareCredentialLaunch(input: {
  runtimeRoot: string
  envKey: string
  executable: string
  /** Flags the host built for the harness; they follow the executable. */
  args?: readonly string[]
}): Promise<CredentialLaunch> {
  if (process.platform === 'win32')
    return prepareWindowsCredentialLaunch({
      envKey: input.envKey,
      executable: input.executable,
      ...(input.args ? { args: input.args } : {}),
    })
  if (!ENV_KEY.test(input.envKey)) throw new Error('the credential environment key is not valid')
  const directory = join(input.runtimeRoot, 'launch')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const pipe = join(directory, randomUUID())
  await new Promise<void>((resolve, reject) => {
    const child = spawn('mkfifo', ['-m', '600', pipe], { stdio: 'ignore' })
    child.on('error', reject)
    child.on('exit', (code) =>
      code === 0 ? resolve() : reject(new Error('could not create the credential pipe'))
    )
  })
  const discard = () => rmSync(pipe, { force: true })
  return {
    argv: [
      '/bin/sh',
      '-c',
      LAUNCHER,
      'adea-launch',
      pipe,
      input.envKey,
      input.executable,
      ...(input.args ?? []),
    ],
    async deliver(secret) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          // Opening the read side releases a writer still blocked in open().
          try {
            closeSync(openSync(pipe, constants.O_RDONLY | constants.O_NONBLOCK))
          } catch {
            /* the pipe is already gone */
          }
          reject(new Error('the harness launcher did not read its credential'))
        }, DELIVERY_TIMEOUT_MS)
      })
      try {
        await Promise.race([
          (async () => {
            const handle = await open(pipe, 'w')
            try {
              await handle.write(`${secret}\n`)
            } finally {
              await handle.close()
            }
          })(),
          timeout,
        ])
      } finally {
        if (timer) clearTimeout(timer)
        discard()
      }
    },
    discard,
  }
}
