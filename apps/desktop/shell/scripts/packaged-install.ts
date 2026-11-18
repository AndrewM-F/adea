// Packaging lane: install-location resolution for the bundled component
// manifest (M10 #185, Dev Runtime spec "Local stack supervision").
//
// The manifest's `installLocation` is resolved per the component's
// `installKind`: a `bundled` label is bundle-relative and this module resolves
// it against the Electrobun-built .app, proving containment + existence +
// artifact digest before anything is launched (a failed resolution fails the
// manifest — the manifest never describes an artifact the bundle does not
// contain). A `managed-data-dir` label is data-dir-relative under the
// owner-only data root: the artifact is installed at runtime by its owning
// lifecycle (the Cortana add-on) and may truthfully be ABSENT — absence is
// a typed resolution state, never a failure and never fabricated as present.
//
//
// Pure resolution over the real bundle and data dir: no side effects beyond
// reading files.
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'

import {
  decodeComponentManifest,
  type ComponentManifest,
  type ComponentSpec,
} from '../src/supervision/component-manifest'
import type { ComponentCommand } from '../src/supervision/process-adapter'
import { selectDevAppBundle } from './packaged-bundle-selection'

/** Bundle-relative label of the bundled Bun runtime. */
export const BUN_INSTALL_LABEL = 'Contents/MacOS/bun'
/** Bundle-relative label of the packaged app launcher binary. */
export const LAUNCHER_INSTALL_LABEL = 'Contents/MacOS/launcher'

export type InstallResolution =
  | { ok: true; label: string; absolutePath: string; bytes: number; digestSha256: string }
  | { ok: false; label: string; reason: string }

function sha256File(path: string): string {
  const hasher = createHash('sha256')
  hasher.update(readFileSync(path))
  return hasher.digest('hex')
}

/** Containment-only resolve of a label against a root: the label must be
 *  non-empty and relative, and must resolve strictly inside the root. Shared
 *  by the bundle-relative and the data-dir-relative resolutions. */
function containedResolve(
  root: string,
  label: string
): { ok: true; absolutePath: string } | { ok: false; reason: string } {
  const rootPath = resolve(root)
  if (label.length === 0) return { ok: false, reason: 'empty install label' }
  if (label.startsWith('/') || label.startsWith('\\')) {
    return { ok: false, reason: 'install label must be root-relative' }
  }
  const absolute = resolve(rootPath, label)
  if (absolute !== rootPath && !absolute.startsWith(rootPath + sep)) {
    return { ok: false, reason: 'resolved path escapes the root' }
  }
  return { ok: true, absolutePath: absolute }
}

/** Resolves one bundle-relative install label to an absolute path inside
 *  `appBundle`. Absolute labels, `..` escapes, and anything that resolves
 *  outside the bundle are refused — an install location can never point at
 *  host state outside the packaged layout. */
export function resolveInstallLocation(appBundle: string, label: string): InstallResolution {
  const contained = containedResolve(appBundle, label)
  if (!contained.ok) return { ok: false, label, reason: contained.reason }
  const { absolutePath: absolute } = contained
  let stats
  try {
    stats = statSync(absolute)
  } catch {
    return { ok: false, label, reason: `no packaged artifact at ${label}` }
  }
  if (!stats.isFile()) {
    return { ok: false, label, reason: `packaged artifact ${label} is not a regular file` }
  }
  return {
    ok: true,
    label,
    absolutePath: absolute,
    bytes: stats.size,
    digestSha256: sha256File(absolute),
  }
}

/**
 * Truthful-absence resolution for a data-dir-relative component label (#185
 * follow-up). Same containment treatment as `resolveInstallLocation` (the
 * label must resolve strictly inside the root), but absence is TYPED, not a
 * failure: a `managed-data-dir` component's artifact is installed at runtime
 * by its owning lifecycle and is legitimately not there before the first
 * ensure. When the artifact exists, its real digest is observed and compared
 * with `expectedDigest` (the manifest's pin) — a mismatch is surfaced
 * truthfully (`digestMatchesPin: false`: install drift the owning lifecycle
 * heals), never silently accepted and never fatal here.
 */
export type DataDirInstallResolution =
  | {
      ok: true
      absent: false
      label: string
      absolutePath: string
      bytes: number
      digestSha256: string
      digestMatchesPin: boolean
    }
  | {
      ok: true
      absent: true
      label: string
      absolutePath: string
      /** Why the artifact is absent — installing it is the owner's job. */
      reason: string
    }
  | { ok: false; label: string; reason: string }

export function resolveDataDirInstall(
  dataDir: string,
  label: string,
  options?: { expectedDigest?: string }
): DataDirInstallResolution {
  const contained = containedResolve(dataDir, label)
  if (!contained.ok) return { ok: false, label, reason: contained.reason }
  const { absolutePath: absolute } = contained
  if (!existsSync(absolute)) {
    return {
      ok: true,
      absent: true,
      label,
      absolutePath: absolute,
      reason: 'not installed yet (the owning lifecycle installs it on first ensure)',
    }
  }
  let stats
  try {
    stats = statSync(absolute)
  } catch {
    return { ok: false, label, reason: `data-dir artifact ${label} is not observable` }
  }
  if (!stats.isFile()) {
    return { ok: false, label, reason: `data-dir artifact ${label} is not a regular file` }
  }
  const digestSha256 = sha256File(absolute)
  return {
    ok: true,
    absent: false,
    label,
    absolutePath: absolute,
    bytes: stats.size,
    digestSha256,
    digestMatchesPin:
      options?.expectedDigest === undefined || digestSha256 === options.expectedDigest,
  }
}

/** Finds the Electrobun-built .app under the shell build directory, or null
 *  when the packaged lane has not built yet.
 *
 *  The selection is FAIL-CLOSED and shared with the packaged lane wrapper
 *  (the `packaged-bundle-selection.ts` module beside this one): only the
 *  development target the repository pins — `dev-macos-arm64/Adea-dev.app` — qualifies. A
 *  stable-only build root, a bundle built for another architecture, a bundle
 *  with another name, or an ambiguous build root selects NOTHING, so a packaged
 *  proof can never be run against a bundle the lane does not mean to prove. */
export function findAppBundle(buildRoot: string): string | null {
  return selectDevAppBundle({
    buildRoot,
    exists: existsSync,
    listDirectory: (dir: string) => {
      try {
        return readdirSync(dir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
      } catch {
        return []
      }
    },
  }).bundle
}

export type PackagedIdentity = {
  appBundle: string
  version: string
  channel: string
  /** Resolved facts for every packaged component label, in manifest order. */
  resolutions: InstallResolution[]
}

/** Reads the bundle's own version identity (Resources/version.json). */
export function readPackagedIdentity(appBundle: string): PackagedIdentity {
  const versionPath = resolve(appBundle, 'Contents/Resources/version.json')
  let version = '0.0.0'
  let channel = 'dev'
  try {
    const parsed = JSON.parse(readFileSync(versionPath, 'utf8')) as Record<string, unknown>
    if (typeof parsed.version === 'string') version = parsed.version
    if (typeof parsed.channel === 'string') channel = parsed.channel
  } catch {
    // A bundle without a readable version.json still resolves components;
    // the identity falls back to the decoder defaults.
  }
  return { appBundle: resolve(appBundle), version, channel, resolutions: [] }
}

/**
 * Resolves the REAL packaged components: every `bundled` component's install
 * label is resolved through `resolveInstallLocation`, the artifact digest is
 * the actual SHA-256 of the bundled bytes, and a label that fails resolution
 * fails the build — the manifest never describes an artifact the bundle does
 * not contain.
 *
 * Components:
 * - `app-shell`: the Electrobun launcher binary. Resolved and digested only —
 *   starting a GUI app binary is not part of the headless evidence lane, so
 *   it stays an optional, never-started component (optional components never
 *   gate baseline readiness).
 */
export function resolvePackagedComponents(appBundle: string): {
  specs: ComponentSpec[]
  identity: PackagedIdentity
  commands: (dataDir: string) => Record<string, ComponentCommand>
} {
  const identity = readPackagedIdentity(appBundle)
  const resolutions: InstallResolution[] = [
    resolveInstallLocation(appBundle, LAUNCHER_INSTALL_LABEL),
  ]
  identity.resolutions = resolutions
  const failed = resolutions.find((entry) => !entry.ok)
  if (failed) {
    throw new Error(
      `packaged install-location resolution failed: ${failed.label} — ${
        (failed as { reason: string }).reason
      }`
    )
  }
  const [launcher] = resolutions as Array<Extract<InstallResolution, { ok: true }>>

  const appVersion = `${identity.version}`
  const specs: ComponentSpec[] = [
    {
      id: 'app-shell',
      product: 'Adea desktop shell launcher (Electrobun)',
      version: appVersion,
      platform: 'darwin',
      arch: 'arm64',
      digestSha256: launcher.digestSha256,
      signature: 'c2ln',
      compatibility: { minAppVersion: '0.1.0', maxAppVersion: '99.0.0' },
      installLocation: LAUNCHER_INSTALL_LABEL,
      installKind: 'bundled',
      dataLocation: 'app-shell',
      startupPhase: 0,
      dependsOn: [],
      healthProbe: { kind: 'process', intervalMs: 15_000, unhealthyAfterMs: 45_000 },
      protocol: null,
      rollbackTargetVersion: null,
      required: false,
    },
  ]
  return {
    specs,
    identity,
    // Resolution-only: the launcher is never started by the headless lane.
    commands: () => ({}),
  }
}

/** The strict decoded manifest of the packaged components alone. */
export function buildPackagedManifest(appBundle: string): {
  manifest: ComponentManifest
  identity: PackagedIdentity
  commands: (dataDir: string) => Record<string, ComponentCommand>
} {
  const resolved = resolvePackagedComponents(appBundle)
  const decoded = decodeComponentManifest({ schemaVersion: 1, components: resolved.specs })
  if (!decoded.ok) throw new Error(`packaged manifest rejected: ${decoded.reason}`)
  return { manifest: decoded.manifest, identity: resolved.identity, commands: resolved.commands }
}

/** What the production shell entry loads at boot: the running bundle (when
 *  the entry is packaged) and its strictly decoded component manifest, or the
 *  typed reason the manifest is absent. An absent manifest is not an error —
 *  it is the shell's truthful no-supervision state. */
export type RunningManifestLoad =
  | { ok: true; appBundle: string; manifest: ComponentManifest }
  | { ok: false; appBundle: string | null; reason: string }

/** Locates the .app bundle the running shell itself was launched from, given
 *  the bundled main process's directory. The packaged entry anchors at
 *  different depths per layout: Electrobun's flat-file branch loads the shell
 *  entry from `Contents/Resources/app/bun/index.js` (launcher `main.js`:
 *  `join(appFolderPath, 'bun', 'index.js')`), so the real bundle root is four
 *  levels up — issue #1039: the previous fixed three-level hop landed on
 *  `Contents`, never matched, and every packaged boot (any install path,
 *  including /Applications) misread itself as a repo dev run. Fixtures and
 *  asar-adjacent layouts anchor at `Contents/Resources/app`. The bundle root
 *  is therefore the first bounded walk-up ancestor that is a `.app` AND
 *  carries the bundled Bun runtime (`Contents/MacOS/bun`) — the same marker
 *  the manifest resolution requires, so an unrelated `.app` ancestor (and a
 *  repo dev run, and any test tree) never matches. */
export function findRunningAppBundle(entryDir: string): string | null {
  let candidate = resolve(entryDir)
  for (let depth = 0; depth < 8; depth += 1) {
    if (candidate.endsWith('.app') && existsSync(join(candidate, BUN_INSTALL_LABEL))) {
      return candidate
    }
    const parent = resolve(candidate, '..')
    if (parent === candidate) return null
    candidate = parent
  }
  return null
}

/**
 * The production shell entry's manifest load (the #185 one-supervisor wiring):
 * locates the running bundle with `findRunningAppBundle` and resolves its
 * packaged component manifest through `buildPackagedManifest`'s strict
 * install-location resolution and decode. Not running packaged, or a bundle
 * whose resolution or decode fails, returns `ok: false` with the reason — the
 * caller then boots the truthful no-supervision composition. It never throws
 * and never fabricates a manifest.
 */
export function loadPackagedManifestForEntry(entryDir: string): RunningManifestLoad {
  const appBundle = findRunningAppBundle(entryDir)
  if (!appBundle) {
    return {
      ok: false,
      appBundle: null,
      reason: 'the shell is not running from a packaged app bundle',
    }
  }
  try {
    return { ok: true, appBundle, manifest: buildPackagedManifest(appBundle).manifest }
  } catch (error) {
    return {
      ok: false,
      appBundle,
      reason: error instanceof Error ? error.message : String(error),
    }
  }
}
