// Fails unless every named kind of JUnit report was written.
//
//   bun scripts/ci/require-junit-reports.ts DIRECTORY PREFIX [PREFIX ...]
//
// For each PREFIX the directory must hold at least one `PREFIX*.xml`, and none of them may be
// empty. A fleet qualification run reads these reports, and both Bun and Playwright exit 0 when a
// report cannot be written, so a lane that passed without one has not shown its result.
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** One file a JUnit report directory holds. */
export interface ReportFile {
  readonly name: string
  readonly size: number
}

/** The two streams the command writes to. */
export interface ReportLog {
  log: (line: string) => void
  error: (line: string) => void
}

/** The problems, one line each; empty when every prefix has its reports. */
export function missingJunitReports(
  prefixes: readonly string[],
  files: readonly ReportFile[]
): string[] {
  const problems = []
  for (const prefix of prefixes) {
    const matching = files.filter(({ name }) => name.startsWith(prefix) && name.endsWith('.xml'))
    if (matching.length === 0) problems.push(`no ${prefix}*.xml report was written`)
    for (const file of matching) if (file.size === 0) problems.push(`${file.name} is empty`)
  }
  return problems
}

/** The files of a directory with their sizes; none when the directory is not there. */
export function reportFiles(
  directory: string,
  {
    readdir = readdirSync,
    stat = statSync,
  }: {
    readdir?: (directory: string) => string[]
    stat?: (path: string) => { size: number }
  } = {}
): ReportFile[] {
  try {
    return readdir(directory).map((name) => ({ name, size: stat(join(directory, name)).size }))
  } catch {
    // A missing folder is the plainest way to have no report.
    return []
  }
}

/** The command: prints what is missing and returns the exit status. */
export function main(
  argv: readonly string[],
  {
    files = reportFiles,
    log = console,
  }: { files?: (directory: string) => ReportFile[]; log?: ReportLog } = {}
): number {
  const [directory, ...prefixes] = argv
  if (!directory || prefixes.length === 0) {
    log.error('usage: require-junit-reports.ts DIRECTORY PREFIX [PREFIX ...]')
    return 2
  }
  const problems = missingJunitReports(prefixes, files(directory))
  for (const problem of problems) log.error(`JUnit report check: ${problem}`)
  if (problems.length === 0) log.log(`JUnit report check: ${prefixes.join(', ')} present`)
  return problems.length === 0 ? 0 : 1
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)))
