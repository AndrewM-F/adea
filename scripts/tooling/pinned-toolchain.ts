// The Bun and Node versions the repository pins, and where an installed copy of each is.
//
// Tests whose result depends on the exact toolchain (bundler output bytes, cache keys) use these
// instead of whatever `bun` or `node` happens to be first on PATH. The pins are read from the
// repository's own `.mise.toml`, with `package.json` as the fallback; `toolchain-pin.test.ts` keeps
// the two in agreement. An installed copy is found on PATH or in the mise install directory, which
// is where the pinned toolchain lives on a runner that installed it with mise.
import { Effect } from 'effect'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { hostSync, runHostSync } from './host-effect.ts'

const root = resolve(import.meta.dirname, '../..')

type Tool = 'bun' | 'node'

/** The versions the repository pins, read from its own configuration. */
export const pinnedVersionsEffect = (repository: string = root) =>
  Effect.gen(function* () {
    const manifest = yield* hostSync(
      () =>
        JSON.parse(readFileSync(join(repository, 'package.json'), 'utf8')) as {
          packageManager?: string
          engines?: { node?: string }
        }
    )
    const mise = yield* hostSync(() => readFileSync(join(repository, '.mise.toml'), 'utf8'))
    const tools: Record<string, string> = {}
    for (const line of mise.split('\n')) {
      const match = /^\s*([a-z]+)\s*=\s*"([^"]+)"/.exec(line)
      if (match) tools[match[1]!] = match[2]!
    }
    return {
      bun: tools.bun ?? manifest.packageManager?.replace(/^bun@/, '') ?? '',
      node: tools.node ?? manifest.engines?.node ?? '',
    } satisfies Record<Tool, string>
  })

/** The versions the repository pins, read from its own configuration. */
export function pinnedVersions(repository: string = root): Record<Tool, string> {
  return runHostSync(pinnedVersionsEffect(repository))
}

/** The version a binary reports, without a leading `v`, or '' when it does not answer. */
export const binaryVersionEffect = (binary: string) =>
  hostSync(() => spawnSync(binary, ['--version'], { encoding: 'utf8', timeout: 30_000 })).pipe(
    Effect.map((result) => (result.status !== 0 ? '' : result.stdout.trim().replace(/^v/, '')))
  )

/** The version a binary reports, without a leading `v`, or '' when it does not answer. */
export function binaryVersion(binary: string): string {
  return runHostSync(binaryVersionEffect(binary))
}

function miseDataDirectory(env: Record<string, string | undefined>): string {
  if (env['MISE_DATA_DIR']) return env['MISE_DATA_DIR']
  return join(env['XDG_DATA_HOME'] || join(homedir(), '.local', 'share'), 'mise')
}

/**
 * The path of an installed binary of `tool` at exactly `version`: the first one on PATH that reports
 * it, else mise's install of that version. Undefined when no installed copy is that version.
 */
export const findPinnedBinaryEffect = (
  tool: Tool,
  version: string,
  env: Record<string, string | undefined> = process.env
) =>
  Effect.gen(function* () {
    if (version === '') return undefined
    const candidates = [
      ...(env['PATH'] ?? '')
        .split(delimiter)
        .filter(Boolean)
        .map((directory) => join(directory, tool)),
      join(miseDataDirectory(env), 'installs', tool, version, 'bin', tool),
    ]
    for (const path of candidates) {
      if (!(yield* hostSync(() => existsSync(path)))) continue
      if ((yield* binaryVersionEffect(path)) === version) return path
    }
    return undefined
  })

/**
 * The path of an installed binary of `tool` at exactly `version`: the first one on PATH that reports
 * it, else mise's install of that version. Undefined when no installed copy is that version.
 */
export function findPinnedBinary(
  tool: Tool,
  version: string,
  env: Record<string, string | undefined> = process.env
): string | undefined {
  return runHostSync(findPinnedBinaryEffect(tool, version, env))
}
