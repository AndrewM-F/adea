import { readdir, lstat } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { existsSync, realpathSync } from 'node:fs'
import { Effect } from 'effect'

import {
  HostOperationFailure,
  hostNative,
  hostSync,
  runHostEffect,
  runHostMain,
  runHostSync,
} from '../tooling/host-effect.ts'

export function simPayloadOffenders(paths: readonly string[]): string[] {
  return paths.filter((path) => {
    const normalized = path.replaceAll('\\', '/').toLowerCase()
    return (
      /(^|\/)assets\/agent-sim(\/|$)/.test(normalized) ||
      /(^|\/)(engine|character-designer|room-designer)\.(js|css)$/.test(normalized) ||
      // The repository asset boundary already forbids these engine formats anywhere, so the
      // desktop client may not carry one either, wherever it was moved to. The path is lowercased
      // above, so the match is case-insensitive: CHAIR.OBJ is the same offender as chair.obj.
      /\.(glb|gltf|fbx|obj|blend|ktx2|basis)$/.test(normalized) ||
      /(^|\/)basis_transcoder\.(js|wasm)$/.test(normalized)
    )
  })
}

const refuse = (message: string) => Effect.fail(new HostOperationFailure(new Error(message)))

export const inspectClientEffect = (root: string) =>
  Effect.gen(function* () {
    const paths: string[] = []
    let bytes = 0
    const visit = (directory: string): Effect.Effect<void, HostOperationFailure> =>
      Effect.gen(function* () {
        for (const entry of yield* hostNative(() => readdir(directory, { withFileTypes: true }))) {
          const path = join(directory, entry.name)
          const stat = yield* hostNative(() => lstat(path))
          if (stat.isSymbolicLink())
            return yield* refuse('Desktop client must not contain symlinks')
          if (stat.isDirectory()) yield* visit(path)
          else if (stat.isFile()) {
            paths.push(relative(root, path))
            bytes += stat.size
          }
        }
      })
    yield* visit(root)
    if (!paths.includes('index.html')) return yield* refuse('Desktop client is missing index.html')
    const offenders = simPayloadOffenders(paths)
    if (offenders.length)
      return yield* refuse(`Desktop contains Sim payload: ${offenders.join(', ')}`)
    return { files: paths.length, bytes, simPayloadFiles: 0 }
  })

export function inspectClient(
  root: string
): Promise<{ files: number; bytes: number; simPayloadFiles: number }> {
  return runHostEffect(inspectClientEffect(root))
}

export const inspectArchiveEffect = (archive: string) =>
  Effect.gen(function* () {
    const result = yield* hostSync(() =>
      spawnSync('tar', ['--zstd', '-tf', archive], {
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
      })
    )
    if (result.error || result.status !== 0)
      return yield* refuse('Could not list installed desktop archive')
    const paths = result.stdout.split('\n').filter(Boolean)
    if (!paths.includes('Adea.app/Contents/Resources/app/client/index.html')) {
      return yield* refuse('Installed desktop archive is missing client/index.html')
    }
    const offenders = simPayloadOffenders(paths)
    if (offenders.length)
      return yield* refuse(`Desktop contains Sim payload: ${offenders.join(', ')}`)
    return { files: paths.length, simPayloadFiles: 0 }
  })

export function inspectArchive(archive: string): { files: number; simPayloadFiles: number } {
  return runHostSync(inspectArchiveEffect(archive))
}

/** The command: `<--client|--archive> PATH`; prints the inspection, or the refusal with exit 1. */
export const mainEffect = (argv: readonly string[]) =>
  Effect.gen(function* () {
    const [mode, target] = argv
    if (!target || mode === undefined || !['--client', '--archive'].includes(mode)) {
      return yield* refuse('usage: check-desktop-sim-payload.ts <--client|--archive> PATH')
    }
    const inspected =
      mode === '--client' ? yield* inspectClientEffect(target) : yield* inspectArchiveEffect(target)
    console.log(JSON.stringify(inspected))
  }).pipe(
    Effect.catch(({ original }) =>
      Effect.sync(() => {
        console.error(original instanceof Error ? original.message : original)
        process.exitCode = 1
      })
    )
  )

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  await runHostMain(mainEffect(process.argv.slice(2)))
}
