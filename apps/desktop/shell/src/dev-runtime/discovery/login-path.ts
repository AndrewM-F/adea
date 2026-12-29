// The PATH a person's own terminal has, for an app that was not started from one.
//
// A macOS app opened from the Dock or Finder inherits launchd's PATH (`/usr/bin:/bin:/usr/sbin:
// /sbin`): none of Homebrew, nvm, mise, asdf, ~/.local/bin or anything a shell profile adds. Every
// harness installed there is invisible to discovery and can't find its own runtime (`node`) when
// launched. The login shell is asked once, with a fixed command and a bounded wait, for the PATH it
// builds; its directories are appended after the app's own, so nothing the app was given is
// shadowed. Only PATH crosses back; the shell's other output is discarded.
import { spawn } from 'node:child_process'
import { fromHost } from '../../flatpak-host'

/** How long the first scan waits. A slower profile's PATH is still added when it answers. */
const LOGIN_PATH_WAIT_MS = 5_000
/** When a shell that has not answered is stopped. */
const LOGIN_PATH_TIMEOUT_MS = 60_000
const LOGIN_PATH_MAX_BYTES = 256 * 1024
const START = '__ADEA_LOGIN_PATH_START__'
const END = '__ADEA_LOGIN_PATH_END__'

type Environment = Record<string, string | undefined>

/** Directory list `extra` appended to `base`, each absolute directory once, `base` first. */
export function mergePathLists(base: string | undefined, extra: string | undefined): string {
  const seen = new Set<string>()
  const merged: string[] = []
  for (const list of [base, extra]) {
    for (const part of (list ?? '').split(':')) {
      if (!part.startsWith('/') || seen.has(part)) continue
      seen.add(part)
      merged.push(part)
    }
  }
  return merged.join(':')
}

/** The PATH between the markers in a login shell's output, or undefined when there is none. */
export function parseLoginShellPath(output: string): string | undefined {
  const start = output.lastIndexOf(START)
  if (start === -1) return undefined
  const end = output.indexOf(END, start)
  if (end === -1) return undefined
  const value = output.slice(start + START.length, end).trim()
  return value.length > 0 ? value : undefined
}

/** The shell to ask: the person's own when it is an absolute path, else the platform default. */
function loginShell(env: Environment): string | undefined {
  if (process.platform === 'win32') return undefined
  const shell = env['SHELL']
  if (shell && shell.startsWith('/')) return shell
  return process.platform === 'darwin' ? '/bin/zsh' : '/bin/sh'
}

/**
 * Run the login shell once (`-ilc`, so both profile and rc files apply, as in a new terminal tab)
 * and read the PATH it ends up with. Resolves undefined on any failure or after the timeout; it
 * never rejects.
 */
function readLoginShellPath(env: Environment = process.env): Promise<string | undefined> {
  const shell = loginShell(env)
  if (!shell) return Promise.resolve(undefined)
  return new Promise((resolve) => {
    let settled = false
    let output = ''
    let child: ReturnType<typeof spawn>
    const finish = (value: string | undefined) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    try {
      child = spawn(shell, ['-ilc', `printf '%s%s%s' '${START}' "$PATH" '${END}'`], {
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...env, TERM: 'dumb' },
        detached: false,
      })
    } catch {
      resolve(undefined)
      return
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(undefined)
    }, LOGIN_PATH_TIMEOUT_MS)
    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return
      output += chunk.toString('utf8')
      // The PATH is all that is wanted. A program the profile left running in the background holds
      // this pipe open, so waiting for it to close would time out and lose the answer.
      const path = parseLoginShellPath(output)
      if (path) {
        finish(path)
        child.stdout?.destroy()
        return
      }
      if (output.length > LOGIN_PATH_MAX_BYTES) {
        child.kill('SIGKILL')
        finish(undefined)
      }
    })
    child.on('error', () => finish(undefined))
    child.on('close', () => finish(parseLoginShellPath(output)))
  })
}

/**
 * Append the login shell's PATH to `env.PATH` in place. Called once at boot; the returned promise
 * settles when `env.PATH` holds both, or after the wait, so discovery's first scan holds for it.
 * nvm and conda can take longer than that on a cold disk: their PATH then reaches the next scan.
 */
export async function importLoginShellPath(
  env: Environment = process.env,
  read: (env: Environment) => Promise<string | undefined> = readLoginShellPath
): Promise<void> {
  const merged = read(env).then((loginPath) => {
    if (loginPath)
      env['PATH'] = mergePathLists(env['PATH'], loginPath.split(':').map(fromHost).join(':'))
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const waited = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, LOGIN_PATH_WAIT_MS)
  })
  await Promise.race([merged, waited])
  clearTimeout(timer)
}
