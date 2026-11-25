// Updates an installed harness for Settings › Providers › Harnesses.
//
// A harness is updated the way it was installed. Discovery identifies an install by its real path,
// and that path names the installer: a bun or npm global lives under that tool's `node_modules`, a
// Homebrew formula or cask under `Cellar` or `Caskroom`, and anything else is the vendor's own
// binary, which updates itself. The update is one fixed-argv child (`bun add -g <package>@latest`,
// `npm install -g …`, `pnpm add -g …`, `brew upgrade …`, `<harness> update`); nothing a caller
// sends reaches the command line, and only the exit code crosses back.
//
// The newest version comes from the npm registry's public `latest` tag for the install's own
// package. It is read on request, kept for a few hours, and sends nothing but the package name.
import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import { basename, dirname } from 'node:path'

import type { DevError, HarnessUpdatePlan } from '../../../../../../packages/types/src/dev-runtime'
import { compareVersions, interpreterDirs, prependPath } from '../discovery/probe'

export type HarnessUpdateSpec = Readonly<{
  /** The npm package that ships this harness, when it has one. */
  npmPackage?: string
  /** The harness's own update subcommand (`claude update`), when it has one. */
  selfUpdateArgv?: readonly string[]
}>

export type ResolvedHarnessUpdate = Readonly<{
  plan: HarnessUpdatePlan
  /** The fixed argv to run: the program first. */
  argv: readonly string[]
  /** Directories the child needs first on PATH to find its own runtime. */
  pathDirs: readonly string[]
  /** The package whose `latest` tag is this harness's newest version. */
  npmPackage?: string
}>

const UPDATE_TIMEOUT_MS = 10 * 60_000
// Short enough that a release published while Adea runs shows up the next time Settings opens.
const LATEST_TTL_MS = 15 * 60_000
const LATEST_TIMEOUT_MS = 5_000
const NPM_PACKAGE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const BREW_NAME = /^[a-z0-9][a-z0-9@._+-]*$/

function devError(code: DevError['code'], message: string, retryable = false): DevError {
  return { code, retryable, message }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * The package a path inside `node_modules` belongs to: the one or two segments after the last
 * `node_modules`. Store folders (`.bun`, `.pnpm`) are never a package, and a platform build that
 * a wrapper package pulls in (`@openai/codex-darwin-arm64`) reads as the wrapper when the path
 * also passes through it.
 */
export function npmPackageOfPath(path: string): string | undefined {
  const parts = path.split('/node_modules/').slice(1)
  const names = parts.flatMap((part) => {
    const [first = '', second = ''] = part.split('/')
    const name = first.startsWith('@') ? `${first}/${second}` : first
    return NPM_PACKAGE.test(name) ? [name] : []
  })
  const last = names.at(-1)
  if (!last) return undefined
  const wrapper = names.find((name) => name !== last && last.startsWith(`${name}-`))
  return wrapper ?? last
}

/** The folder that holds `.bun` for a bun-managed install (`/Users/a` for `/Users/a/.bun/…`). */
function bunHome(executable: string): string | undefined {
  // Bun keeps globals under `install/global/node_modules`, and newer releases link them from its
  // cache (`install/cache/links/<name>@<version>/node_modules/<name>`): both are bun's to update.
  const at = executable.indexOf('/.bun/install/')
  return at > 0 ? executable.slice(0, at) : undefined
}

/**
 * How the install at `executable` (its real path) is updated, or undefined when Adea knows no
 * command for it. `exists` tells whether a program sits at a path; tests pass their own.
 */
export function resolveHarnessUpdate(input: {
  executable: string
  spec?: HarnessUpdateSpec
  exists?: (path: string) => boolean
}): ResolvedHarnessUpdate | undefined {
  const { executable, spec } = input
  const exists = input.exists ?? isFile
  const own = interpreterDirs(executable)

  const brew = executable.match(/^(.*)\/(Cellar|Caskroom)\/([^/]+)\//)
  if (brew && BREW_NAME.test(brew[3]!)) {
    const program = exists(`${brew[1]}/bin/brew`) ? `${brew[1]}/bin/brew` : 'brew'
    const args = brew[2] === 'Caskroom' ? ['upgrade', '--cask', brew[3]!] : ['upgrade', brew[3]!]
    return {
      plan: { manager: 'brew', command: `brew ${args.join(' ')}` },
      argv: [program, ...args],
      pathDirs: [`${brew[1]}/bin`, ...own],
      ...(spec?.npmPackage ? { npmPackage: spec.npmPackage } : {}),
    }
  }

  const packageName = npmPackageOfPath(executable)
  if (packageName) {
    const target = `${packageName}@latest`
    const bun = bunHome(executable)
    if (bun !== undefined) {
      const local = `${bun}/.bun/bin/bun`
      return {
        plan: { manager: 'bun', command: `bun add -g ${target}` },
        argv: [exists(local) ? local : 'bun', 'add', '-g', target],
        pathDirs: own,
        npmPackage: packageName,
      }
    }
    if (/\/pnpm\/(?:global\/|.*\/global\/)/.test(executable)) {
      return {
        plan: { manager: 'pnpm', command: `pnpm add -g ${target}` },
        argv: ['pnpm', 'add', '-g', target],
        pathDirs: own,
        npmPackage: packageName,
      }
    }
    const npm = executable.indexOf('/lib/node_modules/')
    if (npm > 0) {
      const local = `${executable.slice(0, npm)}/bin/npm`
      return {
        plan: { manager: 'npm', command: `npm install -g ${target}` },
        argv: [exists(local) ? local : 'npm', 'install', '-g', target],
        pathDirs: own,
        npmPackage: packageName,
      }
    }
  }

  if (spec?.selfUpdateArgv && spec.selfUpdateArgv.length > 0) {
    return {
      plan: {
        manager: 'self',
        command: `${basename(executable)} ${spec.selfUpdateArgv.join(' ')}`,
      },
      argv: [executable, ...spec.selfUpdateArgv],
      pathDirs: own,
      ...(spec.npmPackage ? { npmPackage: spec.npmPackage } : {}),
    }
  }
  return undefined
}

/** True when `latest` is a newer version than `installed`. */
export function isNewerVersion(latest: string, installed: string): boolean {
  return compareVersions(latest, installed) > 0
}

/** Runs the update and resolves when it exits 0; rejects with a classified error otherwise. */
export function runHarnessUpdate(
  update: ResolvedHarnessUpdate,
  options: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}
): Promise<void> {
  const env = options.env ?? process.env
  const [program, ...args] = update.argv
  if (!program) return Promise.reject(devError('invalid_state', 'the update has no command'))
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      stdio: 'ignore',
      env: {
        ...env,
        // A GUI launch has no shell PATH: the program's own directory carries its runtime.
        PATH: prependPath(
          [...update.pathDirs, ...(program.startsWith('/') ? [dirname(program)] : [])],
          env.PATH
        ),
        // The child has no terminal: it must not stop to ask.
        CI: '1',
        NONINTERACTIVE: '1',
        HOMEBREW_NO_ENV_HINTS: '1',
      },
    })
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      reject(devError('timeout', `${update.plan.command} did not finish in time`, true))
    }, options.timeoutMs ?? UPDATE_TIMEOUT_MS)
    child.once('error', () => {
      clearTimeout(timer)
      reject(devError('spawn_failed', `${update.plan.command} could not start`, true))
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(devError('unavailable', `${update.plan.command} exited with ${code}`, true))
    })
  })
}

type Fetch = (url: string, init: { signal: AbortSignal }) => Promise<Response>

/**
 * The newest published version of each package, read from the npm registry's `latest` tag and
 * kept for a few hours. `read` never touches the network; `refresh` does, once per package while
 * its answer is fresh, and never rejects: a package that could not be read stays unknown.
 */
export function createLatestVersionCache(
  options: {
    fetch?: Fetch
    now?: () => number
    ttlMs?: number
    timeoutMs?: number
    /** Non-essential traffic is off (../../network-policy.ts): the registry is never read. */
    offline?: boolean
  } = {}
) {
  const fetcher = options.fetch ?? ((url, init) => fetch(url, init))
  const now = options.now ?? Date.now
  const ttl = options.ttlMs ?? LATEST_TTL_MS
  const known = new Map<string, { version: string; at: number }>()
  const pending = new Map<string, Promise<void>>()

  async function load(packageName: string): Promise<void> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? LATEST_TIMEOUT_MS)
    try {
      const response = await fetcher(
        `https://registry.npmjs.org/${packageName.replace('/', '%2F')}/latest`,
        { signal: controller.signal }
      )
      if (!response.ok) return
      const version = ((await response.json()) as { version?: unknown }).version
      if (typeof version === 'string' && /^\d+(?:\.\d+){1,3}/.test(version) && version.length <= 64)
        known.set(packageName, { version, at: now() })
    } catch {
      // Offline or refused: the newest version stays unknown.
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    read(packageName: string): string | undefined {
      return known.get(packageName)?.version
    },
    forget(packageName: string): void {
      known.delete(packageName)
    },
    async refresh(packageNames: readonly string[]): Promise<void> {
      if (options.offline) return
      await Promise.all(
        [...new Set(packageNames)].map((packageName) => {
          if (!NPM_PACKAGE.test(packageName)) return undefined
          const entry = known.get(packageName)
          if (entry && now() - entry.at < ttl) return undefined
          let run = pending.get(packageName)
          if (!run) {
            run = load(packageName).finally(() => pending.delete(packageName))
            pending.set(packageName, run)
          }
          return run
        })
      )
    },
  }
}
