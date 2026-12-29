// Updates an installed harness for Settings › Providers › Harnesses.
//
// A harness is updated the way it was installed. Discovery identifies an install by its real path,
// and that path names the installer: a bun or npm global lives under that tool's `node_modules`, a
// pnpm or yarn global under its own global folder, a Homebrew formula or cask under `Cellar` or
// `Caskroom`, a mise tool under `installs/`, a volta tool under its image, a distro package under
// `/usr/lib`, and anything else is the vendor's own binary, which updates itself. The update is one
// fixed-argv child (`bun add -g <package>@latest`, `npm install -g …`, `pnpm add -g …`,
// `yarn global add …`, `brew upgrade …`, `mise use -g …`, `volta install …`, `pacman -S …`,
// `<harness> update`); nothing a caller sends reaches the command line, and only the exit code and
// a fixed failure category cross back — never subprocess output.
//
// An update leaves no second copy behind: mise prunes the version no config uses any more, brew
// cleans its old Cellar version, and the npm-family managers replace the package in place. Adea
// never copies a harness, so there is no Adea-owned backup to grow.
//
// The newest version comes from the npm registry's public `latest` tag for the install's own
// package, or for a vendor binary with no package, from the vendor's own installer script (Cursor
// names its current build there). It is read on request, kept a few minutes, and sends nothing but
// the package name. With no newest version known, Settings offers no update: a button with no
// target cannot tell a person whether it will do anything.
import { envPath, withPath } from '../../env-path'
import { spawn } from 'node:child_process'
import { hostFile } from '../../flatpak-host'
import { statSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { stripVTControlCharacters } from 'node:util'

import type { HarnessUpdatePlan } from '../../../../../../packages/types/src/dev-runtime'
import { compareVersions, interpreterDirs, prependPath } from '../discovery/probe'
import { withTelemetryOptOut } from '../../telemetry-opt-out'
import { devError } from '../dev-error'

export type HarnessUpdateSpec = Readonly<{
  /** The npm package that ships this harness, when it has one. */
  npmPackage?: string
  /** The harness's own update subcommand (`claude update`), when it has one. */
  selfUpdateArgv?: readonly string[]
  /** Where a vendor binary with no npm package publishes its newest version. */
  vendorLatest?: VendorLatestSource
}>

/** Vendor feeds that name a harness's newest build. */
type VendorLatestSource = 'cursor'

/**
 * The key a newest version is cached under: the npm package, or `vendor:<name>` for a vendor
 * feed (a colon never appears in an npm package name).
 */
function latestSourceOf(spec: HarnessUpdateSpec | undefined): string | undefined {
  if (spec?.npmPackage) return spec.npmPackage
  return spec?.vendorLatest ? `vendor:${spec.vendorLatest}` : undefined
}

// Cursor's installer script names the build it installs: `downloads.cursor.com/lab/<build>/…`.
const CURSOR_INSTALLER = 'https://cursor.com/install'
const CURSOR_BUILD = /downloads\.cursor\.com\/lab\/(\d{4}\.\d{1,2}\.\d{1,2}-[0-9a-f]{6,40})\//
const VENDOR_SCRIPT_MAX_CHARS = 256 * 1024

export type ResolvedHarnessUpdate = Readonly<{
  plan: HarnessUpdatePlan
  /** The fixed argv to run: the program first. */
  argv: readonly string[]
  /** Directories the child needs first on PATH to find its own runtime. */
  pathDirs: readonly string[]
  /** The package whose `latest` tag is this harness's newest version. */
  npmPackage?: string
  /** Where this install's newest version is read: an npm package or a `vendor:` feed. */
  latestSource?: string
  /** The harness this install belongs to; its rescan after the update probes only it. */
  harnessId?: string
  /** Extra environment for every command of this update. */
  env?: Readonly<Record<string, string>>
  /** Clean-up commands run after the update succeeds; their failure never fails the update. */
  cleanup?: readonly (readonly string[])[]
}>

const UPDATE_TIMEOUT_MS = 10 * 60_000
// Keep a bounded tail for classification only, never for display.
const STDERR_KEEP_CHARS = 8_192
// Short enough that a release published while Adea runs shows up the next time Settings opens.
const LATEST_TTL_MS = 15 * 60_000
const LATEST_TIMEOUT_MS = 5_000
const VENDOR_SOURCES: ReadonlySet<string> = new Set(['vendor:cursor'])
const NPM_PACKAGE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const BREW_NAME = /^[a-z0-9][a-z0-9@._+-]*$/
const DISTRO_PACKAGE = /^[a-z0-9][a-z0-9@._+-]*$/
// Where a GUI launch finds `brew`, `mise`, `volta`, `pacman` and the shell tools they call.
const SYSTEM_BINS = ['/usr/bin', '/usr/sbin', '/bin', '/sbin']
const HOMEBREW_BINS = ['/opt/homebrew/bin', '/usr/local/bin']

/** Classify locally and return only app-owned messages, never text from a tool. */
export function failureDetail(stderr: string): string | undefined {
  const text = stripVTControlCharacters(stderr).toLowerCase()
  const tls =
    /\b(?:bad protocol version|tls handshake|ssl certificate|certificate verify failed)\b/.test(
      text
    )
  if (/\b(?:provenance|sigstore|tuf metadata)\b/.test(text)) {
    return tls
      ? 'The package provenance check could not connect securely.'
      : 'The package provenance check did not complete.'
  }
  if (tls) return 'The package manager could not establish a secure connection.'
  if (/\b(?:e401|e403|unauthorized|authentication failed)\b/.test(text))
    return 'The package source did not authorize the update.'
  if (/\b(?:eacces|eperm|permission denied)\b/.test(text))
    return 'The package manager did not have permission to update the installation.'
  if (/\b(?:enotfound|eai_again|econnrefused|econnreset|etimedout)\b/.test(text))
    return 'The package manager could not reach the package source.'
  if (/\b(?:registry refused the tarball|e404)\b/.test(text))
    return 'The package source did not provide the requested package.'
  return undefined
}

function isFile(path: string): boolean {
  try {
    return statSync(hostFile(path)).isFile()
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

/**
 * The program to run and the folder it lives in: an absolute path when the install root carries its
 * own copy, else the bare name for PATH. A GUI launch has no shell PATH, so `dir` joins it.
 */
function findProgram(
  candidates: readonly string[],
  fallback: string,
  exists: (path: string) => boolean
): Readonly<{ program: string; dir?: string }> {
  const found = candidates.find((candidate) => exists(candidate))
  return found ? { program: found, dir: dirname(found) } : { program: fallback }
}

/** `dirs` without the holes an optional root leaves, and without repeats. */
function dirsOf(...dirs: readonly (string | undefined)[]): string[] {
  const kept = dirs.filter((dir): dir is string => typeof dir === 'string' && dir.length > 0)
  return [...new Set(kept)]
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
  const { spec } = input
  // A Windows path is read with the separators every layout below is written with.
  const windows = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(input.executable)
  const executable = windows ? input.executable.replaceAll('\\', '/') : input.executable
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
      ...withLatest(latestSourceOf(spec)),
    }
  }

  // Volta owns its tool images: replacing the package any other way would leave its shims pointing
  // at a version volta no longer tracks.
  const volta = executable.match(/^(.*)\/\.volta\/tools\/image\/packages\/((?:@[^/]+\/)?[^/]+)\//)
  if (volta && NPM_PACKAGE.test(volta[2]!)) {
    const root = volta[1]!
    const packageName = volta[2]!
    const found = findProgram([`${root}/.volta/bin/volta`], 'volta', exists)
    const target = `${packageName}@latest`
    return {
      plan: { manager: 'volta', command: `volta install ${target}` },
      argv: [found.program, 'install', target],
      pathDirs: dirsOf(found.dir, `${root}/.volta/bin`, ...own),
      npmPackage: packageName,
      latestSource: packageName,
    }
  }

  // Windows finds an npm global by its launcher (`<prefix>/gemini.cmd`), a file of its own and not a
  // link into the package, which sits beside it in `node_modules`.
  const launcherPrefix =
    windows &&
    spec?.npmPackage &&
    /\.(?:cmd|ps1)$/i.test(executable) &&
    exists(`${dirname(executable)}/node_modules/${spec.npmPackage}/package.json`)
      ? dirname(executable)
      : undefined
  const packageName = launcherPrefix ? spec?.npmPackage : npmPackageOfPath(executable)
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
        latestSource: packageName,
      }
    }
    if (/\/pnpm\/(?:global\/|.*\/global\/)/.test(executable)) {
      return {
        plan: { manager: 'pnpm', command: `pnpm add -g ${target}` },
        argv: ['pnpm', 'add', '-g', target],
        pathDirs: own,
        npmPackage: packageName,
        latestSource: packageName,
      }
    }
    // Yarn's classic global folder. Yarn Berry has no `global add`, so only this layout counts.
    if (/\/yarn\/global\/node_modules\//.test(executable)) {
      return {
        plan: { manager: 'yarn', command: `yarn global add ${target}` },
        argv: ['yarn', 'global', 'add', target],
        pathDirs: own,
        npmPackage: packageName,
        latestSource: packageName,
      }
    }
    // npm's own prefix, on POSIX (`<prefix>/lib/node_modules`) and Windows (`<prefix>/node_modules`
    // with `npm.cmd` beside it).
    const lib = executable.indexOf('/lib/node_modules/')
    const prefix = lib > 0 ? executable.slice(0, lib) : undefined
    const roaming = /^(.*\/AppData\/Roaming\/npm)\/node_modules\//i.exec(executable)?.[1]
    const npmPrefix = prefix ?? launcherPrefix ?? roaming
    if (npmPrefix !== undefined) {
      const local = [`${npmPrefix}/bin/npm`, `${npmPrefix}/npm.cmd`].find((path) => exists(path))
      return {
        plan: { manager: 'npm', command: `npm install -g ${target}` },
        // Node's own folder, on PATH, holds npm when the prefix does not.
        argv: [local ?? (windows ? 'npm.cmd' : 'npm'), 'install', '-g', target],
        pathDirs: own,
        npmPackage: packageName,
        latestSource: packageName,
      }
    }
  }

  // mise keeps each tool in its own version folder (`installs/<tool>/<version>`). Only mise may move
  // the pin its config holds. `mise upgrade --global` is not enough: its `latest` skips any release
  // younger than `minimum_release_age` (24 hours by default), skips a tool no global config names,
  // and trusts a version list cached for an hour, so it exits 0 with nothing newer. `mise use
  // --global --pin` with the version named outright (the registry's newest, which is what Settings
  // offered; see `targetHarnessUpdate`) writes it to the global config and installs it; `mise prune`
  // then removes the old version unless another config still uses it. A tool whose request Adea
  // cannot name (a non-npm backend) stays unoffered: its own updater would write into a folder mise
  // owns, which is how a "successful" update changes nothing.
  const mise = executable.match(/^(.*\/mise)\/installs\/([^/]+)\/[^/]+\//)
  if (mise) {
    if (!mise[2]!.startsWith('npm-') || !spec?.npmPackage) return undefined
    const dataDir = mise[1]!
    const home = dataDir.endsWith('/.local/share/mise')
      ? dataDir.slice(0, -'/.local/share/mise'.length)
      : undefined
    const found = findProgram(
      [
        ...dirsOf(home && `${home}/.local/bin/mise`),
        ...HOMEBREW_BINS.map((bin) => `${bin}/mise`),
        '/usr/bin/mise',
      ],
      'mise',
      exists
    )
    const tool = `npm:${spec.npmPackage}`
    const args = ['use', '--global', '--pin', `${tool}@latest`]
    return {
      plan: { manager: 'mise', command: `mise ${args.join(' ')}` },
      argv: [found.program, ...args],
      pathDirs: dirsOf(found.dir, home && `${home}/.local/bin`, ...HOMEBREW_BINS, ...SYSTEM_BINS),
      npmPackage: spec.npmPackage,
      latestSource: spec.npmPackage,
      // `@latest` (with no known newest version) must read the registry now, not an hour-old list.
      env: { MISE_FETCH_REMOTE_VERSIONS_CACHE: '0' },
      cleanup: [[found.program, 'prune', tool]],
    }
  }

  // A distro package lives under `/usr/lib/<name>`; only pacman may replace it, and only as root,
  // so the command runs through the desktop's elevation helper. Without one, the install is named
  // but not offered: a GUI launch cannot answer sudo's password prompt.
  const distro = executable.match(/^\/usr\/lib\/([^/]+)\//)
  if (
    distro &&
    distro[1] !== 'node_modules' &&
    DISTRO_PACKAGE.test(distro[1]!) &&
    exists('/usr/bin/pacman')
  ) {
    const distroPackage = distro[1]!
    // pacman needs root: pkexec asks through the desktop, while sudo -n never prompts, so a
    // missing credential fails loudly instead of hanging a window that has no terminal.
    const elevate = exists('/usr/bin/pkexec')
      ? ['/usr/bin/pkexec']
      : exists('/usr/bin/sudo')
        ? ['/usr/bin/sudo', '-n']
        : []
    if (elevate.length > 0) {
      const args = ['pacman', '-S', '--noconfirm', distroPackage]
      return {
        plan: { manager: 'pacman', command: `pacman -S --noconfirm ${distroPackage}` },
        argv: [...elevate, ...args],
        pathDirs: [...SYSTEM_BINS],
        ...(spec?.npmPackage ? { npmPackage: spec.npmPackage } : {}),
        ...withLatest(latestSourceOf(spec)),
      }
    }
  }

  if (spec?.selfUpdateArgv && spec.selfUpdateArgv.length > 0) {
    return {
      plan: {
        manager: 'self',
        command: `${basename(executable)} ${spec.selfUpdateArgv.join(' ')}`,
      },
      argv: [input.executable, ...spec.selfUpdateArgv],
      pathDirs: own,
      ...(spec.npmPackage ? { npmPackage: spec.npmPackage } : {}),
      ...withLatest(latestSourceOf(spec)),
    }
  }
  return undefined
}

function withLatest(source: string | undefined): { latestSource?: string } {
  return source ? { latestSource: source } : {}
}

// A dated build (`2026.12.02-5c6ebdc`, Cursor's format): the date orders builds, and two builds of
// one day differ only by their commit, which has no order.
const DATED_BUILD = /^(\d{4}\.\d{1,2}\.\d{1,2})-([0-9a-f]{6,40})$/

/**
 * True when `latest` is a newer version than `installed`. Dotted versions compare by number; two
 * dated builds of the same day compare by commit, so a different build of that day is newer, since
 * the feed only ever names the current one.
 */
export function isNewerVersion(latest: string, installed: string): boolean {
  const order = compareVersions(latest, installed)
  if (order !== 0) return order > 0
  const left = DATED_BUILD.exec(latest.trim())
  const right = DATED_BUILD.exec(installed.trim())
  return Boolean(left && right && left[2] !== right[2])
}

/**
 * What to say when the update command exits 0 but the install did not move. Silence reads as a
 * broken button, so the notice names the command and why that manager had nothing to give.
 */
export function unchangedUpdateNotice(
  plan: HarnessUpdatePlan,
  harnessName: string,
  version: string
): string {
  const reason = {
    brew: 'Homebrew has no newer build yet.',
    bun: 'bun installed nothing newer.',
    mise: 'mise kept the version a project mise.toml pins; update that pin to move it.',
    npm: 'npm installed nothing newer for this package.',
    pacman: 'pacman has no newer package yet.',
    pnpm: 'pnpm installed nothing newer.',
    self: "the harness's own updater changed nothing.",
    volta: 'volta installed nothing newer.',
    yarn: 'yarn installed nothing newer.',
  } satisfies Record<HarnessUpdatePlan['manager'], string>
  return `${plan.command} finished, but ${harnessName} is still ${version}: ${reason[plan.manager]}`
}

/**
 * The update aimed at one known version. mise is told the registry's newest version by name, so
 * neither its cached version list nor its release-age filter on `latest` can hold it back. Any
 * other manager, or a version that is not a plain release number, keeps the update as resolved.
 */
export function targetHarnessUpdate(
  update: ResolvedHarnessUpdate,
  version: string | undefined
): ResolvedHarnessUpdate {
  if (
    update.plan.manager !== 'mise' ||
    !version ||
    !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)
  )
    return update
  const pinned = (arg: string) =>
    arg.endsWith('@latest') ? `${arg.slice(0, -'latest'.length)}${version}` : arg
  const argv = update.argv.map(pinned)
  return {
    ...update,
    argv,
    plan: { ...update.plan, command: `mise ${argv.slice(1).join(' ')}` },
  }
}

/**
 * Runs the update and resolves when it exits 0; rejects with a classified error otherwise. Its
 * clean-up commands run afterwards, and a failed clean-up leaves the update successful.
 */
export async function runHarnessUpdate(
  update: ResolvedHarnessUpdate,
  options: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}
): Promise<void> {
  await runUpdateCommand(update, update.argv, options)
  for (const argv of update.cleanup ?? []) {
    await runUpdateCommand(update, argv, options).catch(() => undefined)
  }
}

function runUpdateCommand(
  update: ResolvedHarnessUpdate,
  argv: readonly string[],
  options: { timeoutMs?: number; env?: NodeJS.ProcessEnv }
): Promise<void> {
  const env = options.env ?? process.env
  const [program, ...args] = argv
  if (!program) return Promise.reject(devError('invalid_state', 'the update has no command'))
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      // stdout is noise; stderr is where a manager says why it could not finish.
      stdio: ['ignore', 'ignore', 'pipe'],
      env: withTelemetryOptOut({
        // A GUI launch has no shell PATH: the program's own directory carries its runtime, and
        // the system folders carry the shell tools a manager calls.
        ...withPath(
          env,
          prependPath(
            [
              ...update.pathDirs,
              ...(program.startsWith('/') ? [dirname(program)] : []),
              ...SYSTEM_BINS,
            ],
            envPath(env)
          )
        ),
        // The child has no terminal: it must not stop to ask.
        CI: '1',
        NONINTERACTIVE: '1',
        HOMEBREW_NO_ENV_HINTS: '1',
        ...update.env,
      }),
    })
    // Classify a bounded tail; no subprocess text crosses the runtime boundary.
    let stderr = ''
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-STDERR_KEEP_CHARS)
    })
    const withDetail = (message: string): string => {
      const detail = failureDetail(stderr)
      return detail ? `${message}: ${detail}` : message
    }
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      reject(devError('timeout', withDetail(`${update.plan.command} did not finish in time`), true))
    }, options.timeoutMs ?? UPDATE_TIMEOUT_MS)
    child.once('error', () => {
      clearTimeout(timer)
      reject(devError('spawn_failed', `${update.plan.command} could not start`, true))
    })
    // `close`, not `exit`: the reason is in the last bytes a manager wrote, and `exit` can arrive
    // while its pipe still has them queued.
    child.once('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else
        reject(
          devError(
            'unavailable',
            withDetail(`${update.plan.command} exited with ${code ?? 'a signal'}`),
            true
          )
        )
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
      if (packageName === 'vendor:cursor') {
        const response = await fetcher(CURSOR_INSTALLER, { signal: controller.signal })
        if (!response.ok) return
        const script = (await response.text()).slice(0, VENDOR_SCRIPT_MAX_CHARS)
        const build = CURSOR_BUILD.exec(script)?.[1]
        if (build) known.set(packageName, { version: build, at: now() })
        return
      }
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
          if (!NPM_PACKAGE.test(packageName) && !VENDOR_SOURCES.has(packageName)) return undefined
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
