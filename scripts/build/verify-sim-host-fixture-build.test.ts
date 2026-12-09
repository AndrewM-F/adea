import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { findPinnedBinary, pinnedVersions } from '../tooling/pinned-toolchain'

const ROOT = resolve(import.meta.dir, '../..')
const FIXTURE = resolve(ROOT, 'packages/db/tests/fixtures/sim-procedural')
const SOURCE_REVISION = 'c74618b69f6e25b3b4d40d6fd0a929151408ba52'
const FIXTURE_VERSION = '0.15.26'
// The bundler is the repository's pinned Bun: its output bytes are what the fixture checks in.
const BUN_VERSION = pinnedVersions(ROOT).bun
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const CASE = 'the pinned source commit regenerates the checked-in export and provenance manifest'

// A process that is not the pinned Bun runs the case under an installed pinned Bun instead. Only
// off CI, and only when no pinned Bun is installed at all, is the case skipped, and it says why; on
// CI the pinned Bun is a prerequisite, so the version assertion below still fails the case.
const pinnedBun =
  Bun.version === BUN_VERSION ? process.execPath : findPinnedBinary('bun', BUN_VERSION)
const unavailable =
  pinnedBun === undefined && process.env['CI'] !== 'true'
    ? `Bun ${BUN_VERSION} (pinned in .mise.toml) is not installed and this is Bun ${Bun.version}`
    : undefined
if (unavailable) console.warn(`skipping the fixture regeneration: ${unavailable}`)

describe('pinned Agent Sim procedural fixture export', () => {
  test.skipIf(unavailable !== undefined)(CASE, async () => {
    if (Bun.version !== BUN_VERSION && pinnedBun !== undefined) {
      const run = spawnSync(pinnedBun, ['test', import.meta.path, '--test-name-pattern', CASE], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 120_000,
      })
      expect(run.status, `${run.stdout}${run.stderr}`).toBe(0)
      expect(run.stderr).toMatch(/^\s*1 pass$/m)
      expect(run.stderr).toMatch(/^\s*0 fail$/m)
      return
    }
    expect(Bun.version).toBe(BUN_VERSION)
    expect(await readFile(join(FIXTURE, 'README.md'), 'utf8')).toContain(SOURCE_REVISION)

    const sourcePath = join(ROOT, 'fixtures/procedural/engine.js')
    const source = await readFile(sourcePath)
    expect(digest(source)).toBe('f9e43601faf85f20c2c7af77444281b7d2ff6cf7b03eeb29457c05f3e83e1a90')

    const loaded: string[] = []
    const build = await Bun.build({
      entrypoints: [sourcePath],
      target: 'browser',
      format: 'esm',
      plugins: [
        {
          name: 'deny-fixture-imports',
          setup(builder) {
            builder.onResolve({ filter: /.*/ }, (args) => {
              if (args.importer) throw new Error(`Fixture import denied: ${args.path}`)
              return { path: resolve(args.path) }
            })
            builder.onLoad({ filter: /.*/ }, async (args) => {
              loaded.push(args.path)
              return { contents: await readFile(args.path, 'utf8'), loader: 'js' }
            })
          },
        },
      ],
    })
    expect(build.success).toBe(true)
    expect(loaded).toEqual([sourcePath])
    const engine = Buffer.from(await build.outputs[0]!.arrayBuffer())
    const engineManifest = Buffer.from(
      `${JSON.stringify({ version: FIXTURE_VERSION, fixture: true, surfaces: {} }, null, 2)}\n`
    )
    const provenance = Buffer.from(
      `${JSON.stringify(
        {
          kind: 'synthetic-procedural-fixture',
          version: FIXTURE_VERSION,
          source: {
            path: 'fixtures/procedural/engine.js',
            sha256: digest(source),
            rights: 'Adea proprietary; internal use authorized',
          },
          dependencies: [],
          embeddedInputs: [],
          outputs: {
            'engine.js': digest(engine),
            'engine.json': digest(engineManifest),
          },
          bundler: { name: 'Bun', version: BUN_VERSION },
        },
        null,
        2
      )}\n`
    )

    expect(engine).toEqual(await readFile(join(FIXTURE, 'engine.txt')))
    expect(engineManifest).toEqual(await readFile(join(FIXTURE, 'engine.json')))
    expect(provenance).toEqual(await readFile(join(FIXTURE, 'provenance.json')))
  })
})
