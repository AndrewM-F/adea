import { createHash } from 'node:crypto'
import { readFileSync, existsSync, mkdirSync, copyFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { Effect } from 'effect'

import { type HostOperationFailure, hostSync, runHostSync } from '../tooling/host-effect.ts'

const fixture = new URL('../../apps/web/test/fixtures/source-contracts/', import.meta.url)
const commit = '6c296fbe561b755bda0fa87f7e1a05ab451bc2f7'
const setupCommand = 'bun scripts/orchestration/setup-source-contract-tests.ts'
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
/** The digest of one fixture file. */
const hashOf = (url: URL) => hostSync(() => hash(readFileSync(url)))

/** One immutable source file of the pinned control plane, and the digest it must keep. */
interface SourceFileProvenance {
  path: string
  sha256: string
}

/** The fixture's provenance: the pin it came from and the digests every file must keep. */
export interface SourceContractProvenance {
  repository: string
  commit: string
  zodVersion: string
  sourceFiles: Record<string, SourceFileProvenance>
  setupFiles: Record<string, string>
  licenseSha256: string
}

/** Reads the fixture's provenance, narrowing the parsed JSON at the boundary. */
const readProvenance = Effect.gen(function* () {
  const value: unknown = yield* hostSync(() =>
    JSON.parse(readFileSync(new URL('provenance.json', fixture), 'utf8'))
  )
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return yield* Effect.fail(new Error('Source contract fixture provenance is not an object'))
  return value as SourceContractProvenance
})

/** Options for the fixture check; a caller that only reads the pin turns the dependency off. */
export interface VerifySourceContractOptions {
  requireDependency?: boolean
}

/** Checks the fixture against its pin; with the dependency required, also its install and runtime copy. */
export const verifySourceContractFixtureEffect = ({
  requireDependency = true,
}: VerifySourceContractOptions = {}): Effect.Effect<boolean, Error | HostOperationFailure> =>
  Effect.gen(function* () {
    const manifest = yield* readProvenance
    if (
      manifest.repository !== 'https://github.com/adea-ai/control-plane.git' ||
      manifest.commit !== commit ||
      manifest.zodVersion !== '4.6.5' ||
      Object.keys(manifest.sourceFiles).length !== 9
    )
      return yield* Effect.fail(
        new Error('Source contract fixture provenance does not match the immutable pin')
      )
    for (const [name, source] of Object.entries(manifest.sourceFiles)) {
      if (
        !/^[a-z-]+\.ts$/.test(name) ||
        source.path !== `packages/contracts/src/${name}` ||
        (yield* hashOf(new URL(`source/${name}.snapshot`, fixture))) !== source.sha256
      )
        return yield* Effect.fail(new Error(`Immutable source contract fixture mismatch: ${name}`))
    }
    for (const [name, expected] of Object.entries(manifest.setupFiles)) {
      if (
        !['index.ts', 'package.json', 'bun.lock'].includes(name) ||
        (yield* hashOf(new URL(name, fixture))) !== expected
      )
        return yield* Effect.fail(new Error(`Source contract fixture setup mismatch: ${name}`))
    }
    if ((yield* hashOf(new URL('LICENSE', fixture))) !== manifest.licenseSha256)
      return yield* Effect.fail(new Error('Source contract fixture license mismatch'))
    const packagePath = new URL('node_modules/zod/package.json', fixture)
    const installedPackage: unknown = yield* hostSync(() =>
      existsSync(packagePath) ? JSON.parse(readFileSync(packagePath, 'utf8')) : undefined
    )
    const installed =
      typeof installedPackage === 'object' &&
      installedPackage !== null &&
      (installedPackage as { version?: unknown }).version === manifest.zodVersion
    if (requireDependency && !installed)
      return yield* Effect.fail(
        new Error(`Pinned source contract fixture dependency is missing. Run: ${setupCommand}`)
      )
    if (requireDependency) {
      const generated = [
        ...Object.entries(manifest.sourceFiles).map(([name, source]) => [name, source.sha256]),
        ['index.ts', manifest.setupFiles['index.ts']],
      ]
      for (const [name, expected] of generated) {
        const path = new URL(`.runtime/${name}`, fixture)
        const current = yield* hostSync(() =>
          existsSync(path) ? hash(readFileSync(path)) : undefined
        )
        if (current === undefined || current !== expected)
          return yield* Effect.fail(
            new Error(`Pinned source contract runtime is missing or changed. Run: ${setupCommand}`)
          )
      }
    }
    return installed
  })

export function verifySourceContractFixture(options: VerifySourceContractOptions = {}): boolean {
  return runHostSync(verifySourceContractFixtureEffect(options))
}

/** Installs the pinned dependency when it is missing, refreshes the runtime copy and verifies both. */
const setupSourceContractTestsEffect = (args: readonly string[]) =>
  Effect.gen(function* () {
    if (args.some((arg) => arg !== '--verify-only'))
      return yield* Effect.fail(new Error('Unknown source contract setup argument'))
    const verifyOnly = args.includes('--verify-only')
    if (!(yield* verifySourceContractFixtureEffect({ requireDependency: false })) && !verifyOnly)
      yield* hostSync(() =>
        execFileSync(
          'bun',
          ['install', '--cwd', fileURLToPath(fixture), '--frozen-lockfile', '--ignore-scripts'],
          { stdio: 'inherit' }
        )
      )
    if (!verifyOnly) {
      const manifest = yield* readProvenance
      yield* hostSync(() => {
        mkdirSync(new URL('.runtime/', fixture), { recursive: true })
        for (const name of Object.keys(manifest.sourceFiles))
          copyFileSync(
            new URL(`source/${name}.snapshot`, fixture),
            new URL(`.runtime/${name}`, fixture)
          )
        copyFileSync(new URL('index.ts', fixture), new URL('.runtime/index.ts', fixture))
      })
    }
    yield* verifySourceContractFixtureEffect()
    console.log(`Source contract tests ready at immutable CP ${commit} (Zod 4.6.5)`)
  })

if (import.meta.main) runHostSync(setupSourceContractTestsEffect(process.argv.slice(2)))
