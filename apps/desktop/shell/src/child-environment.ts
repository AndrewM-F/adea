// What the shell's child processes inherit on Linux.
//
// The Linux launcher re-executes itself with `LD_PRELOAD=./libcef.so:./libvk_swiftshader.so` and
// `LD_LIBRARY_PATH=<app>/bin`, because the shell's own Bun process loads CEF. Every process the
// shell started inherited both: `git`, `rg`, `gsettings`, the Pi host, agent CLIs, and Herdr Core,
// whose shells and terminal programs inherited them in turn. A child started in the app's `bin`
// folder (the shell's working directory) loaded the whole 451 MB CEF library before running a
// line of its own: `gsettings monitor` measured 19.6 MB PSS instead of 0.8 MB on Omarchy
// (2026-12-04). Elsewhere the relative preload failed with an `ld.so` warning on stderr, and the
// library path let the app's bundled libraries shadow the system's.
//
// The shell needs neither once it runs, and CEF's own helpers are started by native code from the
// process environment, which `process.env` writes never reach. So the shell drops the app's
// entries from `process.env` (Node's child_process reads it) and gives `Bun.spawn` and
// `Bun.spawnSync`, which read the native environment unless handed one, `process.env` as their
// default. Entries the user set themselves stay.
// First: inside a Flatpak it gives the shell the computer's environment and programs.
import './flatpak-host'
import { basename, dirname, resolve } from 'node:path'

/** The libraries the launcher preloads for CEF. */
const APP_PRELOADS = new Set(['libcef.so', 'libvk_swiftshader.so'])

type Environment = Record<string, string | undefined>

/**
 * `env` without the launcher's CEF preloads and without the app's `bin` folder on the library
 * path. A variable left empty is removed. Returns the names it changed.
 */
export function dropAppLibraryEnvironment(env: Environment, binDirectory: string): string[] {
  const changed: string[] = []
  const bin = resolve(binDirectory)
  const preload = env.LD_PRELOAD
  if (preload !== undefined) {
    const kept = preload
      .split(/[:\s]+/)
      .filter((entry) => entry !== '')
      .filter((entry) => {
        if (!APP_PRELOADS.has(basename(entry))) return true
        // A relative entry is the launcher's own (`./libcef.so`, resolved in `bin`).
        return entry.startsWith('/') && dirname(resolve(entry)) !== bin
      })
    if (kept.join(':') !== preload) {
      changed.push('LD_PRELOAD')
      if (kept.length > 0) env.LD_PRELOAD = kept.join(':')
      else delete env.LD_PRELOAD
    }
  }
  const libraryPath = env.LD_LIBRARY_PATH
  if (libraryPath !== undefined) {
    const kept = libraryPath
      .split(':')
      .filter((entry) => entry !== '' && resolve(bin, entry) !== bin)
    if (kept.join(':') !== libraryPath) {
      changed.push('LD_LIBRARY_PATH')
      if (kept.length > 0) env.LD_LIBRARY_PATH = kept.join(':')
      else delete env.LD_LIBRARY_PATH
    }
  }
  return changed
}

type SpawnHost = {
  spawn: (...args: never[]) => unknown
  spawnSync: (...args: never[]) => unknown
}

/**
 * Makes `host.spawn` and `host.spawnSync` default to `env()` when a call names no environment.
 * Both call shapes are covered: `(argv, options)` and `({ cmd, ...options })`.
 */
export function defaultSpawnEnvironment(host: SpawnHost, env: () => Environment): void {
  for (const name of ['spawn', 'spawnSync'] as const) {
    const original = host[name] as (...args: unknown[]) => unknown
    const wrapped = (first: unknown, second?: unknown, ...rest: unknown[]) => {
      if (Array.isArray(first)) {
        const options = (second ?? {}) as Record<string, unknown>
        return original(first, options.env === undefined ? { ...options, env: env() } : options)
      }
      if (first && typeof first === 'object') {
        const options = first as Record<string, unknown>
        return original(
          options.env === undefined ? { ...options, env: env() } : options,
          second,
          ...rest
        )
      }
      return original(first, second, ...rest)
    }
    ;(host as Record<string, unknown>)[name] = wrapped
  }
}

/** Applies both at shell start on Linux; a no-op elsewhere. */
export function cleanChildEnvironment(
  platform: NodeJS.Platform = process.platform,
  execPath: string = process.execPath
): string[] {
  if (platform !== 'linux') return []
  const changed = dropAppLibraryEnvironment(process.env, dirname(execPath))
  if (changed.length > 0) defaultSpawnEnvironment(Bun as unknown as SpawnHost, () => process.env)
  return changed
}

cleanChildEnvironment()
