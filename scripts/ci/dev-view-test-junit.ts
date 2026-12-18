// Keep the existing Dev View test selection and isolate each half in its own Bun process.
// The complete overlay exhausts the 4 GiB Linux runner when one process keeps every file.
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseJunit } from '../evidence/junit.ts'

export function testCommand(extra: readonly string[], timeout?: string): string[] {
  return [
    'test',
    '--isolate',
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

function child(extra: readonly string[]): number {
  const result = Bun.spawnSync(
    [process.execPath, ...testCommand(extra, process.env['ADEA_TEST_TIMEOUT_MS'])],
    { stdio: ['inherit', 'inherit', 'inherit'] }
  )
  if (result.signalCode) console.error(`Dev View test process stopped with ${result.signalCode}`)
  return result.exitCode ?? 1
}

export function run(
  extra: readonly string[],
  test: (extra: readonly string[]) => number = child
): number {
  const target = junitTarget(extra)
  if (!target) return test(extra)
  const dest = resolve(target)
  const temporary = mkdtempSync(join(dirname(dest), '.dev-view-junit-'))
  try {
    const parts = [1, 2].map((n) => join(temporary, `shard-${n}.xml`))
    const statuses = parts.map((part, index) =>
      test([`--shard=${index + 1}/2`, '--reporter=junit', `--reporter-outfile=${part}`])
    )
    // Preserve complete assertion failures for CI. An interrupted shard without a full report
    // cannot yield a passed or partial canonical report, regardless of the shell exit status.
    const merged = mergeReports(parts.map((part) => readFileSync(part, 'utf8')))
    const staged = join(temporary, 'complete.xml')
    writeFileSync(staged, merged, { flag: 'wx' })
    renameSync(staged, dest)
    return statuses.find((status) => status !== 0) ?? 0
  } finally {
    rmSync(temporary, { force: true, recursive: true })
  }
}

if (import.meta.main) {
  try {
    process.exitCode = run(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Dev View tests could not report')
    process.exitCode = 1
  }
}
