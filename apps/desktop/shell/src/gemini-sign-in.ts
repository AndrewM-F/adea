// Gemini CLI's own sign-in for an isolated provider account (provider-profiles.ts, adea#450).
//
// Gemini CLI has no `login` command. Its ACP server (`gemini --acp`) offers the methods it can sign
// in with in its `initialize` answer, and `authenticate` with `oauth-personal` ("Log in with
// Google") runs its own browser flow: in ACP mode it opens the browser without asking in a terminal
// first, waits for Google's redirect on a local port, writes the sign-in to
// `<GEMINI_CLI_HOME>/.gemini/oauth_creds.json` and records the method in that home's settings.
// Checked against @google/gemini-cli 0.74.1. Nothing is prompted, no session is opened and no model
// is called: the process is stopped as soon as `authenticate` answers.
//
// No API key reaches it: every Gemini, Google and Vertex AI key setting of this process is left out,
// so the sign-in is the person's Google account and never a key that happens to be in the
// environment.
import { homedir } from 'node:os'

import { interpreterDirs, prependPath } from './dev-runtime/discovery/probe'
import { envPath, withPath } from './env-path'
import { accountCredentialEnv } from './provider-credential-env'
import { withTelemetryOptOut } from './telemetry-opt-out'

/** The ACP auth method id Gemini CLI uses for "Log in with Google". */
const GEMINI_GOOGLE_SIGN_IN_METHOD = 'oauth-personal'

/** Settings that would make Gemini sign in with something other than the person's Google account. */
const LEFT_OUT = [...accountCredentialEnv('gemini'), 'GEMINI_CLI_HOME', 'NO_BROWSER']

type Json = Record<string, unknown>

/**
 * Starts `argv` (the CLI and `--acp`), asks it to sign in with Google, and resolves 0 once it says
 * it did; 1 when it refused or offers no Google sign-in; -1 when it could not start, ended, or
 * `timeoutMs` passed or `signal` aborted. The process is always stopped before this resolves.
 */
export async function runAcpGoogleSignIn(input: {
  argv: readonly string[]
  env: Readonly<Record<string, string | undefined>>
  cwd: string
  timeoutMs: number
  signal?: AbortSignal
}): Promise<number> {
  let child: ReturnType<typeof Bun.spawn>
  try {
    child = Bun.spawn([...input.argv], {
      cwd: input.cwd,
      env: input.env as Record<string, string>,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'ignore',
    })
  } catch {
    return -1
  }
  const stdin = child.stdin as { write(data: string): unknown; flush?(): void; end?(): void }
  const send = (message: Json) => {
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
    stdin.flush?.()
  }
  const answers = new Map<number, (message: Json) => void>()
  const ask = (id: number, method: string, params: Json) =>
    new Promise<Json>((resolve) => {
      answers.set(id, resolve)
      send({ id, method, params })
    })
  const ended = new Promise<Json>((resolve) => {
    void (async () => {
      const decoder = new TextDecoder()
      let buffer = ''
      try {
        for await (const chunk of child.stdout as ReadableStream<Uint8Array>) {
          buffer += decoder.decode(chunk, { stream: true })
          let newline: number
          while ((newline = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, newline).trim()
            buffer = buffer.slice(newline + 1)
            if (!line) continue
            let message: Json
            try {
              message = JSON.parse(line) as Json
            } catch {
              continue
            }
            if (typeof message['method'] === 'string') {
              // The client offers nothing; any request the server makes of it is refused.
              if (message['id'] !== undefined)
                send({
                  id: message['id'],
                  error: { code: -32601, message: 'method not supported by this client' },
                })
              continue
            }
            const answer = answers.get(message['id'] as number)
            if (answer) {
              answers.delete(message['id'] as number)
              answer(message)
            }
          }
        }
      } catch {
        // A closed pipe ends the read.
      }
      resolve({ error: { message: 'ended' } })
    })()
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<Json>((resolve) => {
    timer = setTimeout(() => resolve({ error: { message: 'timed out' } }), input.timeoutMs)
    input.signal?.addEventListener('abort', () => resolve({ error: { message: 'ended' } }), {
      once: true,
    })
  })
  const within = (asked: Promise<Json>) => Promise.race([asked, ended, timedOut])
  let code = -1
  try {
    const initialized = await within(
      ask(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} })
    )
    const result = initialized['result'] as Json | undefined
    if (result) {
      const methods = Array.isArray(result['authMethods']) ? (result['authMethods'] as Json[]) : []
      if (!methods.some((method) => method?.['id'] === GEMINI_GOOGLE_SIGN_IN_METHOD)) code = 1
      else {
        const signedIn = await within(
          ask(2, 'authenticate', { methodId: GEMINI_GOOGLE_SIGN_IN_METHOD })
        )
        const error = signedIn['error'] as Json | undefined
        code = !error
          ? 0
          : error['message'] === 'timed out' || error['message'] === 'ended'
            ? -1
            : 1
      }
    }
  } finally {
    clearTimeout(timer)
    try {
      stdin.end?.()
    } catch {
      // Already closed.
    }
    try {
      child.kill()
    } catch {
      // Already gone.
    }
    await Promise.race([child.exited, Bun.sleep(5_000)])
    try {
      child.kill('SIGKILL')
    } catch {
      // Already gone.
    }
  }
  return code
}

/** The production sign-in: this process's environment minus key settings, plus the profile's. */
export function runGeminiSignIn(
  cli: string,
  extra: Readonly<Record<string, string>>,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<number> {
  const inherited: Record<string, string | undefined> = { ...process.env }
  for (const name of LEFT_OUT) delete inherited[name]
  const env = { ...inherited, ...extra }
  return runAcpGoogleSignIn({
    argv: [cli, '--acp'],
    // A GUI launch has no shell PATH: an npm install's own Node comes first, as for its sessions.
    env: withTelemetryOptOut(withPath(env, prependPath(interpreterDirs(cli), envPath(env)))),
    cwd: extra['GEMINI_CLI_HOME'] ?? homedir(),
    timeoutMs,
    ...(signal ? { signal } : {}),
  })
}
