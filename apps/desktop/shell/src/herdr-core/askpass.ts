// Password and passphrase prompts for SSH machines.
//
// Core dials a machine with no terminal, so ssh cannot ask on one. Instead
// Core's dial command starts ssh through `env` with `SSH_ASKPASS` naming a
// small helper Adea writes beside its known_hosts file, and
// `SSH_ASKPASS_REQUIRE=force`. Only that one ssh gets those variables: Core's
// own environment, and so every terminal it runs, never sees them.
//
// When ssh needs a password, a key passphrase or a one-time code, it runs the
// helper with the question. The helper hands the question to this process
// over loopback with a per-run token, waits, and prints what the person typed
// for ssh to read. The question waits here until the person answers it in
// Settings, cancels it, or two minutes pass. An answer goes to that one ssh
// and is then dropped: it is never stored, logged or shown again.
//
// When the app is not running, the helper cannot reach it and exits with an
// error, so ssh fails as it did in batch mode.
//
// Windows has no `env` and no `sh`, and a `.cmd` helper would hand ssh's
// question (server text) to cmd.exe to parse. So there Core's dial command
// starts a small launcher script under the app's Bun, which starts ssh with
// the variables set for it alone. `SSH_ASKPASS` is the app's Bun itself and
// `BUN_OPTIONS` names the helper script: Bun runs that script with ssh's
// question as its argument, and no shell is ever in between. Windows' ssh has
// no shared login (nor does a Unix one whose socket path cannot fit), so then an
// answer is remembered in memory for a minute and handed to the next ssh of the
// same dial; the same ssh asking again (a wrong answer) always goes back to the
// person.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { isolatedBunArgs } from '../isolated-bun'

/** What ssh asked for, as Adea can tell from its question. */
export type AskpassKind = 'password' | 'passphrase' | 'code'

/** One question ssh is waiting on. The answer is never part of it. */
type AskpassPrompt = Readonly<{
  id: string
  /** The Core machine name the dial is for. */
  machine: string
  kind: AskpassKind
  /** ssh's question as it asked it, trimmed; for a one-time code it is the server's text. */
  prompt: string
  askedAt: string
}>

export type SshAskpass = {
  /**
   * The words Core's dial command starts with, before `ssh`, for one machine: `env` with the
   * helper's variables, or on Windows the launcher under the app's Bun. Empty when prompts are not
   * available here (a helper or Bun path ssh could not be given).
   */
  launcher(machine: string): readonly string[]
  /**
   * ssh options that let one login carry every dial to the same host for a minute: Core dials
   * several times to install itself, and the person should be asked once, not each time.
   */
  sshOptions(): readonly string[]
  /** The questions waiting for an answer, oldest first. */
  pending(): readonly AskpassPrompt[]
  /** Answers one question, or cancels it with `undefined`. False when it is no longer waiting. */
  answer(id: string, secret: string | undefined): boolean
  /** Fires whenever a question arrives or ends. */
  onChange(listener: () => void): () => void
  close(): void
}

const ASKPASS_TIMEOUT_MS = 120_000
/** How long a login stays open for the next dial once nothing uses it. */
const CONTROL_PERSIST_SECONDS = 60
/** At most this many questions wait at once; ssh asks one at a time per dial. */
const MAX_PENDING = 8
const MAX_PROMPT = 512
const MAX_SECRET = 1024
const MACHINE = /^[a-z0-9][a-z0-9_-]{0,31}$/
const SESSION = /^[a-z0-9][a-z0-9-]{0,63}$/
/** ssh is handed the helper path through a whitespace-split command line. */
const SSH_SAFE = /^[A-Za-z0-9/._~:+@-]+$/
/**
 * The same rule on Windows: a drive path, no spaces; Bun also splits BUN_OPTIONS on them, and reads
 * a backslash there as an escape, so the launcher hands it forward slashes.
 */
const WINDOWS_SAFE = /^[A-Za-z]:[\\/][A-Za-z0-9\\/._~+@-]*$/
/** Without a shared login, how long an answer is handed to the next ssh of the same dial. */
const REUSE_MS = 60_000

/** The kind of question from ssh's wording. */
export function askpassKind(prompt: string): AskpassKind {
  if (/passphrase/i.test(prompt)) return 'passphrase'
  if (/password/i.test(prompt)) return 'password'
  return 'code'
}

/** A question as it can be shown: printable, one block of text, bounded. */
function shownPrompt(prompt: string): string {
  // eslint-disable-next-line no-control-regex
  const printable = prompt.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '').trim()
  return printable.length > MAX_PROMPT ? `${printable.slice(0, MAX_PROMPT - 1)}…` : printable
}

function shellQuoted(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** The helper ssh runs: hands the question to this app, prints the answer, nothing else. */
function helperScript(port: number, token: string): string {
  return `// Written by Adea for ssh's SSH_ASKPASS. Asks the running Adea app; holds no secret.
const kind = process.env.SSH_ASKPASS_PROMPT
// A notice (touch your security key) needs no answer; a yes/no confirmation is refused.
if (kind === 'none') process.exit(0)
if (kind === 'confirm') process.exit(1)
try {
  const reply = await fetch('http://127.0.0.1:${port}/askpass', {
    method: 'POST',
    headers: { authorization: 'Bearer ${token}', 'content-type': 'application/json' },
    body: JSON.stringify({
      machine: process.env.ADEA_ASKPASS_MACHINE ?? '',
      prompt: process.argv[2] ?? '',
      // The ssh asking: the same one asking again means its last answer was wrong.
      ssh: process.ppid,
    }),
  })
  if (reply.status !== 200) process.exit(1)
  process.stdout.write((await reply.text()) + '\\n')
} catch {
  process.exit(1)
}
`
}

/**
 * Windows' dial command: starts the one ssh with the helper's variables, and nothing else.
 * @public The tests import this.
 */
export function launcherScript(runtime: string, helper: string, config: string): string {
  const options = [...isolatedBunArgs(config), helper].join(' ').replaceAll('\\', '/')
  return `// Written by Adea for Herdr Core's ssh dial on Windows. Holds no secret.
const [machine = '', ...command] = process.argv.slice(2)
if (command.length === 0) process.exit(2)
const child = Bun.spawn(command, {
  stdio: ['inherit', 'inherit', 'inherit'],
  env: {
    ...process.env,
    SSH_ASKPASS: ${JSON.stringify(runtime)},
    SSH_ASKPASS_REQUIRE: 'force',
    BUN_OPTIONS: ${JSON.stringify(options)},
    ADEA_ASKPASS_MACHINE: machine,
  },
})
process.exit(await child.exited)
`
}

function writePrivate(path: string, text: string, mode: number): void {
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, text, { mode })
  chmodSync(temporary, mode)
  renameSync(temporary, path)
}

/**
 * Where ssh keeps the shared login for one Core session. `%C` expands to a 40-character hash, and
 * ssh first binds a temporary name 18 characters longer; a Unix socket path holds 103 bytes on
 * macOS. When the directory beside known_hosts is too deep, a short private one under the home
 * folder is used; when neither fits, there is no shared login and each dial asks.
 */
function controlPath(dir: string, session: string, home: string): string | undefined {
  const name = `cm-${createHash('sha256').update(session).digest('hex').slice(0, 8)}-%C`
  for (const base of [dir, join(home, '.adea', 'ssh')]) {
    const path = join(base, name)
    if (Buffer.byteLength(path) - 2 + 40 + 18 > 103 || !SSH_SAFE.test(base)) continue
    if (privateDir(base)) return path
  }
  return undefined
}

/** A directory only this user can enter: made if missing, refused if it is a link or someone else's. */
function privateDir(path: string): boolean {
  try {
    mkdirSync(path, { recursive: true, mode: 0o700 })
    const stat = lstatSync(path)
    if (!stat.isDirectory() || stat.uid !== process.getuid?.()) return false
    chmodSync(path, 0o700)
    return true
  } catch {
    return false
  }
}

type Waiting = {
  prompt: AskpassPrompt
  settle: (secret: string | undefined) => void
}

export function createSshAskpass(input: {
  /** The directory beside Adea's known_hosts: private to this user and free of whitespace. */
  dir: string
  /** The Core session the helper is for, so two app profiles never share one. */
  session: string
  /** The Bun the helper runs with: the app's own. */
  runtime: string
  /** The home folder, for the short socket directory when `dir` is too deep. */
  home?: string
  platform?: NodeJS.Platform
  timeoutMs?: number
  now?: () => number
}): SshAskpass {
  const platform = input.platform ?? process.platform
  const timeoutMs = input.timeoutMs ?? ASKPASS_TIMEOUT_MS
  const now = input.now ?? Date.now
  const waiting = new Map<string, Waiting>()
  const listeners = new Set<() => void>()
  const changed = () => {
    for (const listener of listeners) listener()
  }
  const token = Buffer.from(randomBytes(32).toString('base64url'))
  const windows = platform === 'win32'
  const helper = join(input.dir, `askpass-${input.session}`)
  const launch = `${helper}-launch.mjs`
  const config = `${helper}.bunfig.toml`
  const usable =
    SESSION.test(input.session) &&
    (windows
      ? WINDOWS_SAFE.test(helper) && WINDOWS_SAFE.test(input.runtime)
      : SSH_SAFE.test(helper))
  // Without a shared login (always on Windows): the last answer per machine and question, for the
  // next ssh of the same dial.
  let reuse = false
  const recent = new Map<string, { secret: string; ssh: number; at: number }>()
  const remember = (key: string, entry: { secret: string; ssh: number; at: number }) => {
    recent.set(key, entry)
    // Dropped a minute after it was last handed out, used or not.
    const timer = setTimeout(() => {
      if (recent.get(key) === entry) recent.delete(key)
    }, REUSE_MS)
    timer.unref?.()
  }

  function ask(machine: string, prompt: string, ssh?: number): Promise<string | undefined> {
    const key = `${machine}\u0000${prompt}`
    const kept = recent.get(key)
    recent.delete(key)
    if (reuse && kept && ssh !== undefined && kept.ssh !== ssh && now() - kept.at <= REUSE_MS) {
      remember(key, { ...kept, ssh, at: now() })
      return Promise.resolve(kept.secret)
    }
    return new Promise((resolve) => {
      const id = randomUUID()
      const timer = setTimeout(() => settle(undefined), timeoutMs)
      const settle = (secret: string | undefined) => {
        if (!waiting.delete(id)) return
        clearTimeout(timer)
        if (reuse && secret !== undefined && ssh !== undefined)
          remember(key, { secret, ssh, at: now() })
        resolve(secret)
        changed()
      }
      waiting.set(id, {
        prompt: {
          id,
          machine,
          kind: askpassKind(prompt),
          prompt: shownPrompt(prompt) || 'Password',
          askedAt: new Date(now()).toISOString(),
        },
        settle,
      })
      changed()
    })
  }

  function authorized(request: Request): boolean {
    const header = request.headers.get('authorization') ?? ''
    const given = Buffer.from(header.startsWith('Bearer ') ? header.slice(7) : '')
    return given.length === token.length && timingSafeEqual(given, token)
  }

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (request.method !== 'POST' || url.pathname !== '/askpass')
      return new Response(null, { status: 404 })
    // A web page in a browser cannot reach this: it would carry an Origin and no token.
    if (request.headers.get('origin') !== null || !authorized(request))
      return new Response(null, { status: 403 })
    const text = await request.text()
    if (text.length > 4096) return new Response(null, { status: 413 })
    let body: { machine?: unknown; prompt?: unknown; ssh?: unknown }
    try {
      body = JSON.parse(text) as typeof body
    } catch {
      return new Response(null, { status: 400 })
    }
    if (typeof body.machine !== 'string' || !MACHINE.test(body.machine))
      return new Response(null, { status: 400 })
    if (typeof body.prompt !== 'string') return new Response(null, { status: 400 })
    if (waiting.size >= MAX_PENDING) return new Response(null, { status: 429 })
    const ssh =
      typeof body.ssh === 'number' && Number.isSafeInteger(body.ssh) && body.ssh > 0
        ? body.ssh
        : undefined
    const secret = await ask(body.machine, body.prompt, ssh)
    if (secret === undefined) return new Response(null, { status: 410 })
    return new Response(secret, {
      status: 200,
      headers: { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' },
    })
  }

  let server: ReturnType<typeof Bun.serve> | undefined
  let ready = false
  if (usable) {
    try {
      server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        // A question waits for a person; the timer above bounds it, not the socket.
        idleTimeout: 0,
        maxRequestBodySize: 8192,
        fetch: handle,
      })
      mkdirSync(input.dir, { recursive: true, mode: 0o700 })
      writePrivate(`${helper}.mjs`, helperScript(server.port!, token.toString()), 0o600)
      if (windows) {
        writePrivate(config, '', 0o600)
        writePrivate(launch, launcherScript(input.runtime, `${helper}.mjs`, config), 0o600)
      } else
        writePrivate(
          helper,
          `#!/bin/sh\nexec ${shellQuoted(input.runtime)} ${isolatedBunArgs('/dev/null').join(' ')} ${shellQuoted(`${helper}.mjs`)} "$@"\n`,
          0o700
        )
      ready = true
    } catch {
      server?.stop(true)
      server = undefined
    }
  }

  // Profiles can share the known_hosts parent (notably macOS's whitespace fallback), so the
  // socket name carries the session: one profile never reuses another's authenticated login.
  const control =
    ready && !windows ? controlPath(input.dir, input.session, input.home ?? homedir()) : undefined
  reuse = ready && control === undefined

  return {
    launcher(machine) {
      if (!ready || !MACHINE.test(machine)) return []
      if (windows) return [input.runtime, ...isolatedBunArgs(config), launch, machine]
      return [
        '/usr/bin/env',
        `SSH_ASKPASS=${helper}`,
        'SSH_ASKPASS_REQUIRE=force',
        `ADEA_ASKPASS_MACHINE=${machine}`,
      ]
    },
    sshOptions() {
      // Windows' ssh has no shared login; the remembered answer stands in for it.
      if (!ready || windows) return []
      if (!control) return ['-o', 'ControlMaster=no', '-o', 'ControlPath=none']
      return [
        '-o',
        'ControlMaster=auto',
        '-o',
        `ControlPath=${control}`,
        '-o',
        `ControlPersist=${CONTROL_PERSIST_SECONDS}`,
      ]
    },
    pending() {
      return [...waiting.values()].map((entry) => entry.prompt)
    },
    answer(id, secret) {
      const entry = waiting.get(id)
      if (!entry) return false
      if (secret !== undefined && (secret.length > MAX_SECRET || /[\r\n]/.test(secret)))
        throw new RangeError('an answer is one line of at most 1024 characters')
      entry.settle(secret)
      return true
    },
    onChange(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    close() {
      // Deleting the entry being visited is safe while iterating a Map.
      for (const entry of waiting.values()) entry.settle(undefined)
      recent.clear()
      server?.stop(true)
      server = undefined
      ready = false
    },
  }
}
