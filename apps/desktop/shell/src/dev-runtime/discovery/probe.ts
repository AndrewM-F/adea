// M10 #30: executable resolution and bounded version probing.
//
// The resolution order and existence-only install probe translate Zeron's
// Rust driver detection (`crates/harness/src/lib.rs` node-version-manager
// bins, `claude/mod.rs` resolve_claude_executable, `acp/mod.rs`
// find_on_paths): an explicit override wins, then PATH, then known
// HOME-relative and absolute install locations. Detection is a filesystem
// probe, never a spawn.
//
// Hard boundaries, all spec-bounded (1 MiB probe output, 64 KiB record,
// 10 seconds): the version probe runs one fixed-argv child of the resolved
// absolute path — no shell text — and kills it on timeout or output overflow.
// Probe output never enters diagnostics; only a classified code does.
import { envPath, executableCandidates, joinPathList, splitPathList } from '../../env-path'
import { isPathInside, samePath } from '../../path-contains'
import { spawn } from 'node:child_process'
import { dirname } from 'node:path'
import { withTelemetryOptOut } from '../../telemetry-opt-out'

const VERSION_PROBE_TIMEOUT_MS = 10_000
const VERSION_PROBE_MAX_BYTES = 1024 * 1024
const VERSION_RECORD_MAX_BYTES = 64 * 1024

export type DiscoveryEnv = Readonly<Record<string, string | undefined>>

export type PathProbe = Readonly<{
  /** True when the path resolves to an existing regular file (follows links). */
  isRegularFile: (path: string) => boolean
  /** Resolved real path, or null when the link is broken or resolution fails. */
  realPath: (path: string) => string | null
  /** Entry names inside a directory, or none when it is missing or unreadable. Optional. */
  listDirectory?: (path: string) => readonly string[]
}>

export type VersionProbeResult =
  | Readonly<{ ok: true; version: string }>
  | Readonly<{
      ok: false
      code:
        | 'version_probe_failed'
        | 'version_probe_timeout'
        | 'version_probe_overflow'
        | 'permission_denied'
    }>

export type VersionProbe = (
  executable: string,
  argv: readonly string[]
) => Promise<VersionProbeResult>

export type ResolvedExecutable =
  | Readonly<{
      found: true
      identity: string
      label: string
      source: 'override' | 'path' | 'known'
    }>
  | Readonly<{ found: false }>

/**
 * Install directories that a shell profile puts on PATH and a GUI launch never sees, probed
 * explicitly (Zeron semantics): language package managers' global bins, Node version managers,
 * shim-based tool managers, and the usual per-user bins. A version manager that keeps one bin per
 * installed version (nvm, fnm) is listed newest first when the probe can read directories.
 */
export function toolInstallBins(
  env: DiscoveryEnv,
  home: string | undefined,
  probe?: Pick<PathProbe, 'listDirectory'>
): string[] {
  if (!home) return []
  const dirs: string[] = []
  const versionBins = (root: string, suffix: string) => {
    const names = probe?.listDirectory?.(root) ?? []
    for (const name of names.toSorted(compareVersionNames)) dirs.push(`${root}/${name}${suffix}`)
  }
  const fnmRoots = [
    env.FNM_DIR,
    `${home}/.local/share/fnm`,
    `${home}/Library/Application Support/fnm`,
    `${home}/.fnm`,
  ]
  for (const root of fnmRoots) if (root) dirs.push(`${root}/aliases/default/bin`)
  if (env.NPM_CONFIG_PREFIX) dirs.push(`${env.NPM_CONFIG_PREFIX}/bin`)
  dirs.push(
    `${home}/.volta/bin`,
    `${home}/.bun/bin`,
    `${home}/Library/pnpm`,
    `${home}/.local/share/pnpm`,
    `${home}/.npm-global/bin`,
    `${home}/.npm-packages/bin`,
    `${home}/.yarn/bin`,
    `${home}/.config/yarn/global/node_modules/.bin`,
    `${home}/.local/share/mise/shims`,
    `${home}/.asdf/shims`,
    `${home}/.proto/bin`,
    `${home}/.proto/shims`,
    `${home}/.deno/bin`,
    `${home}/.cargo/bin`,
    `${home}/go/bin`,
    `${home}/.local/bin`,
    `${home}/bin`
  )
  // nvm keeps one bin per installed version. NVM_VERSIONS names them explicitly (tests); otherwise
  // every installed version is probed, newest first.
  const nvmVersions = `${env.NVM_DIR ?? `${home}/.nvm`}/versions/node`
  const pinned = env.NVM_VERSIONS?.split(':').filter((version) => version.length > 0)
  if (pinned && pinned.length > 0)
    for (const version of pinned) dirs.push(`${nvmVersions}/${version}/bin`)
  else versionBins(nvmVersions, '/bin')
  for (const root of fnmRoots) if (root) versionBins(`${root}/node-versions`, '/installation/bin')
  // mise and asdf keep each installed Node's global npm bins under the version.
  const mise = env.MISE_DATA_DIR ?? `${home}/.local/share/mise`
  versionBins(`${mise}/installs/node`, '/bin')
  versionBins(`${env.ASDF_DATA_DIR ?? `${home}/.asdf`}/installs/nodejs`, '/bin')
  dirs.push('/opt/homebrew/bin', '/usr/local/bin', '/home/linuxbrew/.linuxbrew/bin')
  return dirs
}

/** Newest version directory first (`v22.3.0` before `v20.11.1`); non-versions last, by name. */
function compareVersionNames(left: string, right: string): number {
  const parse = (name: string) =>
    name
      .replace(/^v/, '')
      .split('.')
      .map((part) => Number.parseInt(part, 10))
  const a = parse(left)
  const b = parse(right)
  const aValid = a.every(Number.isFinite)
  const bValid = b.every(Number.isFinite)
  if (aValid !== bValid) return aValid ? -1 : 1
  if (!aValid) return left.localeCompare(right)
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (b[index] ?? 0) - (a[index] ?? 0)
    if (difference !== 0) return difference
  }
  return 0
}

/**
 * Where macOS apps ship a CLI inside their bundle: each `bundlePaths` entry under /Applications,
 * ~/Applications, and every plain folder directly inside them (people group apps, e.g.
 * /Applications/AI), when the probe can read directories.
 */
export function appBundleBins(
  bundlePaths: readonly string[],
  home: string | undefined,
  probe?: Pick<PathProbe, 'listDirectory'>
): string[] {
  if (bundlePaths.length === 0) return []
  const roots = ['/Applications', ...(home ? [`${home}/Applications`] : [])]
  const folders: string[] = []
  for (const root of roots) {
    folders.push(root)
    for (const name of probe?.listDirectory?.(root) ?? []) {
      if (!name.endsWith('.app') && !name.startsWith('.')) folders.push(`${root}/${name}`)
    }
  }
  return folders.flatMap((folder) => bundlePaths.map((relative) => `${folder}/${relative}`))
}

/**
 * Resolve the first existing regular file for one family spec, in override →
 * PATH → HOME-relative → absolute → tool-install-bin → app-bundle order. The label is
 * the executable simple name plus a coarse redacted source hint — never a
 * path.
 */
export function resolveExecutable(options: {
  spec: {
    executableNames: readonly string[]
    envOverride: string
    homeRelativePaths: readonly string[]
    absolutePaths: readonly string[]
    appBundlePaths?: readonly string[]
  }
  env: DiscoveryEnv
  probe: PathProbe
  platform?: NodeJS.Platform
}): ResolvedExecutable {
  const { spec, env, probe, platform = process.platform } = options
  const home = env.HOME
  const override = env[spec.envOverride]
  if (override && override.length > 0) {
    if (!probe.isRegularFile(override)) return { found: false }
    const identity = probe.realPath(override) ?? override
    return {
      found: true,
      identity,
      label: `${spec.executableNames[0] ?? 'harness'} (override)`,
      source: 'override',
    }
  }

  const pathDirs = splitPathList(envPath(env, platform), platform)
  const homeDirs = home ? spec.homeRelativePaths.map((relative) => `${home}/${relative}`) : []
  const absoluteDirs = [...spec.absolutePaths]
  const managerDirs = toolInstallBins(env, home, probe)
  const bundleDirs = appBundleBins(spec.appBundlePaths ?? [], home, probe)
  const searched = [
    ...new Set([...pathDirs, ...homeDirs, ...absoluteDirs, ...managerDirs, ...bundleDirs]),
  ]

  for (const directory of searched) {
    // Windows runs `gemini.cmd`, never the shell script of the bare name npm puts beside it.
    const candidates = spec.executableNames.flatMap((name) =>
      executableCandidates(directory, name, env, platform).map((candidate) => ({ name, candidate }))
    )
    for (const { name, candidate } of candidates) {
      // An unreadable directory must not abort the whole search: skip and
      // keep probing the remaining locations.
      let present: boolean
      try {
        present = probe.isRegularFile(candidate)
      } catch {
        continue
      }
      if (!present) continue
      const real = probe.realPath(candidate)
      // A candidate that exists but cannot be resolved to a real path is a
      // broken install (dangling symlink): skip it rather than adopt an
      // identity we cannot prove.
      if (real === null) continue
      // A tool manager's shim is a link to the manager itself, which picks
      // the tool by the name it was run as: keep the shim's own path.
      const identity = isShimDispatcher(real) ? candidate : real
      const fromPath = pathDirs.includes(directory)
      return {
        found: true,
        identity,
        label: `${name} (${fromPath ? 'path' : labelScope(directory, home, spec.absolutePaths)})`,
        source: fromPath ? 'path' : 'known',
      }
    }
  }
  return { found: false }
}

const SHIM_DISPATCHERS = new Set(['mise', 'rtx', 'asdf', 'proto', 'volta-shim', 'volta'])

/** Whether a resolved executable is a tool manager that dispatches by the name it is run as. */
function isShimDispatcher(realPath: string): boolean {
  return SHIM_DISPATCHERS.has(realPath.slice(realPath.lastIndexOf('/') + 1))
}

/** Coarse redacted source hint for a resolved directory — never a path. */
function labelScope(
  directory: string,
  home: string | undefined,
  absolutePaths: readonly string[]
): string {
  if (directory.includes('.app/Contents/')) return 'app'
  if (home !== undefined && !samePath(home, directory) && isPathInside(home, directory))
    return 'home'
  if (absolutePaths.includes(directory)) return 'system'
  return 'version-manager'
}

/**
 * The directories a harness needs first on PATH to find its own interpreter. A harness is
 * identified by its real path, and an npm or bun global install resolves into the package
 * (`<prefix>/lib/node_modules/<pkg>/dist/index.js`), so the install's own `bin` (where that Node
 * keeps `node`) is recovered from the path as well as the file's own directory.
 */
export function interpreterDirs(identity: string): string[] {
  const dirs = [dirname(identity)]
  const npm = identity.indexOf('/lib/node_modules/')
  if (npm > 0) dirs.push(`${identity.slice(0, npm)}/bin`)
  const bun = identity.indexOf('/.bun/install/global/node_modules/')
  if (bun > 0) dirs.push(`${identity.slice(0, bun)}/.bun/bin`)
  return dirs
}

/** `dirs` then `path`, as one PATH value. */
export function prependPath(dirs: readonly string[], path: string | undefined): string {
  return joinPathList([...dirs, path])
}

/** Extract the first dotted-numeric version token from probe output. */
export function parseVersionOutput(output: string): string | null {
  const firstLine = output.slice(0, VERSION_RECORD_MAX_BYTES).split(/\r?\n/, 1)[0] ?? ''
  const match = firstLine.match(/\d+(?:\.\d+){1,3}(?:[-+][0-9A-Za-z.-]+)?/)
  return match ? match[0] : null
}

function versionParts(version: string): number[] {
  return version
    .split('.')
    .map((part) => Number.parseInt(part, 10))
    .map((part) => (Number.isFinite(part) ? part : 0))
}

/**
 * Compare dotted-numeric versions; non-numeric suffixes compare shorter-first.
 * Returns a negative number when `candidate` is older than `minimum`.
 */
export function compareVersions(candidate: string, minimum: string): number {
  const candidateParts = versionParts(candidate)
  const minimumParts = versionParts(minimum)
  const length = Math.max(candidateParts.length, minimumParts.length)
  for (let index = 0; index < length; index += 1) {
    const left = candidateParts[index] ?? 0
    const right = minimumParts[index] ?? 0
    if (left !== right) return left < right ? -1 : 1
  }
  return 0
}

/**
 * Default version probe: one fixed-argv child process of the resolved
 * absolute path with a 10-second timeout and a 1 MiB output ceiling. Only the
 * parsed version crosses back; output bytes and stderr never leave this
 * function so they cannot enter diagnostics, logs, or inventory state.
 */
export function spawnVersionProbe(
  executable: string,
  argv: readonly string[]
): Promise<VersionProbeResult> {
  return new Promise((resolve) => {
    let settled = false
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(executable, [...argv], {
        stdio: ['ignore', 'pipe', 'ignore'],
        // The child inherits only what the probe needs: locale-stable output,
        // PATH for a script's interpreter (`#!/usr/bin/env node`, found first
        // in the install it came from), and HOME for a wrapper script that
        // finds its install under it (Hermes).
        env: withTelemetryOptOut({
          PATH: prependPath(interpreterDirs(executable), envPath()),
          HOME: process.env.HOME ?? '',
          LANG: 'C',
        }),
      })
    } catch (error) {
      resolve({
        ok: false,
        code:
          (error as NodeJS.ErrnoException).code === 'EACCES'
            ? 'permission_denied'
            : 'version_probe_failed',
      })
      return
    }

    const timeout = setTimeout(() => {
      finish({ ok: false, code: 'version_probe_timeout' })
      child.kill('SIGKILL')
    }, VERSION_PROBE_TIMEOUT_MS)

    let bytes = 0
    let text = ''
    let overflow = false

    function finish(result: VersionProbeResult): void {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      resolve(result)
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      bytes += chunk.byteLength
      if (bytes > VERSION_PROBE_MAX_BYTES) {
        overflow = true
        finish({ ok: false, code: 'version_probe_overflow' })
        child.kill('SIGKILL')
        return
      }
      text += chunk.toString('utf8')
      if (text.length > VERSION_RECORD_MAX_BYTES) text = text.slice(0, VERSION_RECORD_MAX_BYTES)
    })
    child.on('error', (error: NodeJS.ErrnoException) => {
      finish({
        ok: false,
        code: error.code === 'EACCES' ? 'permission_denied' : 'version_probe_failed',
      })
    })
    child.on('close', (code) => {
      if (settled) return
      if (overflow) return
      if (code !== 0) {
        finish({ ok: false, code: 'version_probe_failed' })
        return
      }
      const version = parseVersionOutput(text)
      finish(version === null ? { ok: false, code: 'version_probe_failed' } : { ok: true, version })
    })
  })
}
