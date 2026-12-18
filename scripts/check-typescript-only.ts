// TypeScript-only guard: the repository's JavaScript is being converted to TypeScript, and this
// check keeps it that way. Every `.js`, `.mjs`, `.cjs` and `.jsx` file must either be one of the
// deliberately-untyped exceptions below, or be listed in the baseline of files still awaiting
// conversion. The baseline only shrinks: a converted file simply stops matching, and a *new*
// JavaScript file fails the check.
//
// Part of `bun run lint`, so a ready merge request runs it. When it fails, convert the file to
// TypeScript (`.mjs`/`.js` to `.ts`, `.jsx` to `.tsx`, import specifiers to the new extension) or,
// when the file must stay JavaScript, add it to the exceptions below with the reason.
import { Effect } from 'effect'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type HostOperationFailure,
  hostSync,
  runHostEffect,
  runHostMain,
  runHostSync,
} from './tooling/host-effect.ts'

const root = join(import.meta.dir, '..')

const BASELINE = join(import.meta.dir, 'typescript-only-baseline.json')

const JAVASCRIPT = /\.(?:js|mjs|cjs|jsx)$/

/** Directories that hold no repository source: build output, dependencies, tool state. */
const SKIPPED_DIRECTORIES = new Set([
  'node_modules',
  'dist',
  'dist-desktop',
  'build',
  'build.noindex',
  'coverage',
  'target',
  'report',
  'receipts',
  'test-results',
  'playwright-report',
  'e2e-source-receipts',
])

/**
 * JavaScript that is not awaiting conversion, because its file name or language is part of a
 * contract this repository does not own. Everything else must be TypeScript.
 */
export const EXCEPTIONS: readonly { path: string; why: string }[] = [
  {
    path: 'fixtures/procedural/engine.js',
    why: 'a Sim asset the browser loads by this exact name; packages/db ascertains it',
  },
  {
    path: 'apps/web/postcss.config.mjs',
    why: 'PostCSS loads its configuration by name, before any TypeScript loader runs',
  },
  {
    path: 'apps/desktop/scripts/update-pin.mjs',
    why: 'the shared Renovate runner allowlists this launcher by its exact .mjs path',
  },
  {
    path: 'scripts/fixtures/hutch-preflight-electrobun-resolver.cjs',
    why: 'a CommonJS resolver fixture: the test asserts CommonJS resolution',
  },
  {
    path: 'scripts/fixtures/unit-gate/',
    why: 'plain-JavaScript inputs for the task-gate test, which copies and runs them',
  },
]

function isExceptionSource(path: string): boolean {
  return EXCEPTIONS.some(({ path: exception }) =>
    exception.endsWith('/') ? path.startsWith(exception) : path === exception
  )
}

/** Every JavaScript file in the repository, as a sorted list of POSIX-style relative paths. */
export const javascriptFilesEffect = (
  directory: string = root,
  prefix = ''
): Effect.Effect<string[], HostOperationFailure> =>
  Effect.gen(function* () {
    const found: string[] = []
    const entries = yield* hostSync(() =>
      readdirSync(join(directory, prefix), { withFileTypes: true })
    )
    for (const entry of entries) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') && !['.github', '.railway'].includes(entry.name)) continue
        if (SKIPPED_DIRECTORIES.has(entry.name)) continue
        found.push(...(yield* javascriptFilesEffect(directory, path)))
      } else if (JAVASCRIPT.test(entry.name)) {
        found.push(path)
      }
    }
    // The array is built here, so sorting it in place is the same result as `toSorted`.
    // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target
    return found.sort()
  })

/** Every JavaScript file in the repository, as a sorted list of POSIX-style relative paths. */
export function javascriptFiles(directory: string = root, prefix = ''): string[] {
  return runHostSync(javascriptFilesEffect(directory, prefix))
}

/** JavaScript files that are neither an exception nor in the baseline: the ones that fail. */
export function unconverted(files: readonly string[], baseline: readonly string[]): string[] {
  const allowed = new Set(baseline)
  return files.filter((path) => !isExceptionSource(path) && !allowed.has(path))
}

/** JavaScript still awaiting conversion: the baseline entries that exist and are reprieved. */
export function pending(files: readonly string[], baseline: readonly string[]): string[] {
  const present = new Set(files)
  return baseline.filter((path) => present.has(path))
}

const readBaselineEffect: Effect.Effect<string[], HostOperationFailure> = hostSync(() => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(BASELINE, 'utf8'))
    if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== 'string'))
      throw new Error('the baseline must be a JSON array of paths')
    return parsed as string[]
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return []
    throw error
  }
})

/** The command: reports JavaScript outside the conversion plan and returns the exit status. */
export const mainEffect = (
  argv: readonly string[] = process.argv.slice(2)
): Effect.Effect<number, HostOperationFailure> =>
  Effect.gen(function* () {
    const files = yield* javascriptFilesEffect()
    if (argv.includes('--write-baseline')) {
      const baseline = files.filter((path) => !isExceptionSource(path))
      yield* hostSync(() => writeFileSync(BASELINE, `${JSON.stringify(baseline, null, 2)}\n`))
      console.error(
        `check:typescript-only: baseline holds ${baseline.length} file(s) awaiting conversion`
      )
      return 0
    }

    const baseline = yield* readBaselineEffect
    const offenders = unconverted(files, baseline)
    const remaining = pending(files, baseline)
    if (offenders.length > 0) {
      for (const path of offenders) console.error(`${path}: not TypeScript`)
      console.error(
        `check:typescript-only: ${offenders.length} JavaScript file(s) outside the conversion plan; ` +
          'convert them to TypeScript (a .mjs import becomes the .ts file it now names)'
      )
      return 1
    }
    if (remaining.length > 0)
      console.error(
        `check:typescript-only: ${remaining.length} file(s) still awaiting conversion, no new JavaScript`
      )
    return 0
  })

export function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  return runHostEffect(mainEffect(argv))
}

if (import.meta.main) {
  let code = 1
  await runHostMain(
    mainEffect(process.argv.slice(2)).pipe(
      Effect.map((exit) => {
        code = exit
      })
    )
  )
  process.exit(process.exitCode ?? code)
}
