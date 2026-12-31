// Keep the existing Dev View test selection and isolate each half in its own Bun process.
// The complete overlay exhausts the 4 GiB Linux runner when one process keeps every file.
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Effect } from 'effect'
import { parseJunit } from '../evidence/junit.ts'
import { hostSync, runHostSync } from '../tooling/host-effect.ts'

export function testCommand(extra: readonly string[], timeout?: string): string[] {
  return [
    'test',
    '--isolate=modules',
    `--timeout=${timeout || '5000'}`,
    '--conditions=browser',
    '--preload',
    '@adea-ai/ui/testing/solid-transform',
    'tests',
    ...extra,
  ]
}

export function junitTarget(extra: readonly string[]): string | undefined {
  // The qualification task passes exactly these flags. Leave filtered, watch and interactive
  // invocations unchanged, and do not reinterpret an explicit --shard from a caller.
  if (extra.length !== 2 || extra[0] !== '--reporter=junit') return
  return /^--reporter-outfile=(.+)$/.exec(extra[1])?.[1]
}

export function mergeReports(documents: readonly string[]): string {
  if (documents.length !== 2) throw new Error('Expected both Dev View JUnit reports')
  let total = 0
  const bodies = documents.map((xml) => {
    const document =
      /^<\?xml version="1\.0" encoding="UTF-8"\?>\s*<testsuites name="bun test"[^>]*>([\s\S]*)<\/testsuites>\s*$/.exec(
        xml
      )
    const verified = document && parseJunit(xml)
    if (!document || !verified) throw new Error('Invalid Dev View JUnit shard report')
    total += verified.passCount + verified.failCount
    return document[1]
  })
  const merged = `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="bun test" tests="${total}">${bodies.join('')}</testsuites>\n`
  if (!parseJunit(merged)) throw new Error('Invalid combined Dev View JUnit report')
  return merged
}

function childEffect(extra: readonly string[]) {
  return hostSync(() => {
    const result = Bun.spawnSync(
      [process.execPath, ...testCommand(extra, process.env['ADEA_TEST_TIMEOUT_MS'])],
      { stdio: ['inherit', 'inherit', 'inherit'] }
    )
    if (result.signalCode) console.error(`Dev View test process stopped with ${result.signalCode}`)
    return result.exitCode ?? 1
  })
}

function child(extra: readonly string[]): number {
  return runHostSync(childEffect(extra))
}

function runEffect(extra: readonly string[], test: (extra: readonly string[]) => number = child) {
  return Effect.gen(function* () {
    const target = junitTarget(extra)
    if (!target) return yield* hostSync(() => test(extra))
    const dest = resolve(target)
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const temporary = yield* Effect.acquireRelease(
          hostSync(() => mkdtempSync(join(dirname(dest), '.dev-view-junit-'))),
          (directory) =>
            Effect.sync(() => {
              rmSync(directory, { force: true, recursive: true })
            })
        )
        const parts = [1, 2].map((n) => join(temporary, `shard-${n}.xml`))
        const statuses: number[] = []
        for (const [index, part] of parts.entries()) {
          statuses.push(
            yield* hostSync(() =>
              test([`--shard=${index + 1}/2`, '--reporter=junit', `--reporter-outfile=${part}`])
            )
          )
        }
        // Preserve complete assertion failures for CI. An interrupted shard without a full report
        // cannot yield a passed or partial canonical report, regardless of the shell exit status.
        const documents: string[] = []
        for (const part of parts) {
          documents.push(yield* hostSync(() => readFileSync(part, 'utf8')))
        }
        const merged = yield* hostSync(() => mergeReports(documents))
        const staged = join(temporary, 'complete.xml')
        yield* hostSync(() => writeFileSync(staged, merged, { flag: 'wx' }))
        yield* hostSync(() => renameSync(staged, dest))
        return statuses.find((status) => status !== 0) ?? 0
      })
    )
  })
}

export function run(
  extra: readonly string[],
  test: (extra: readonly string[]) => number = child
): number {
  return runHostSync(runEffect(extra, test))
}

function mainEffect(
  argv: readonly string[],
  test?: (extra: readonly string[]) => number
): Effect.Effect<number> {
  return runEffect(argv, test).pipe(
    Effect.catch((failure) => {
      const error = failure.original
      console.error(error instanceof Error ? error.message : 'Dev View tests could not report')
      return Effect.succeed(1)
    })
  )
}

/** The command's exit code: the tests' own, or 1 with the reason printed when no report is complete. */
export function main(argv: readonly string[], test?: (extra: readonly string[]) => number): number {
  return runHostSync(mainEffect(argv, test))
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2))
}
