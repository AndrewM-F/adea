// Spacing token contract: padding, margins and gaps come from the design
// library's spacing scale, not literal lengths.
//
// A pane that writes `padding: 0.7rem` drifts from its neighbours, and a host
// that forgets padding entirely puts text against the pane edge. Both are
// caught by asking every spacing declaration to go through a token:
// `calc(var(--spacing) * n)` or a `--control-padding-*` / `--pane-padding-*`
// token. Component class names are already held to the Tailwind scale by
// oxlint's `shadcn(no-arbitrary-values)`; this covers the stylesheets.
//
// Existing literals are frozen in `scripts/checks/ui/spacing-token-baseline.json` as a
// per-file ceiling: a file may lose literals but never gain them, and a file
// not listed may have none. Run with `--write-baseline` to lower the ceilings
// after converting a file. `scripts/checks/spacing-token-boundary.test.ts` runs this
// in the validation lane and exercises the scanner itself.

import { Effect } from 'effect'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'

import {
  type HostOperationFailure,
  hostNative,
  runHostEffect,
  runHostMain,
} from '../../tooling/host-effect.ts'

/** Source surfaces to scan, matching the theme color contract. */
export const SCAN_ROOTS = [
  'packages/ui/src',
  'packages/workspace-ui/src',
  'packages/workspace-nav/src',
  'packages/dev-view/src',
  'apps/web/src',
]
const SKIP_DIRECTORIES = new Set(['node_modules', 'dist', 'target', '.turbo'])
export const BASELINE_PATH = 'scripts/checks/ui/spacing-token-baseline.json'

/** Spacing properties, plus custom properties that name a gap, padding or inset. */
const SPACING_DECLARATION =
  /(?:^|[;{\s])((?:padding|margin|gap|row-gap|column-gap|inset|scroll-padding|scroll-margin)(?:-[a-z]+)*|--[\w-]*(?:gap|padding|inset|gutter)[\w-]*)\s*:\s*([^;{}]*)/g
/** A literal length. Hairlines of 1–2px stay legal: they are borders, not spacing. */
const LITERAL_LENGTH = /(?<![\w.-])-?(\d*\.?\d+)(rem|em|px)\b/g
function isHairline(value: string, unit: string): boolean {
  return unit === 'px' && Number(value) <= 2
}

/** Literal spacing lengths in one stylesheet. */
export function scanSource(text: string): string[] {
  const findings: string[] = []
  const withoutComments = text.replace(/\/\*[\s\S]*?\*\//g, (comment) =>
    comment.replace(/[^\n]/g, ' ')
  )
  for (const declaration of withoutComments.matchAll(SPACING_DECLARATION)) {
    const [, property, value] = declaration
    for (const literal of value.matchAll(LITERAL_LENGTH)) {
      if (Number(literal[1]) === 0 || isHairline(literal[1], literal[2])) continue
      findings.push(`${property}: ${value.trim()}`)
      break
    }
  }
  return findings
}

/** Every file under a directory, depth first; nothing when the directory cannot be read. */
function walkEffect(directory: string): Effect.Effect<string[], HostOperationFailure> {
  return Effect.gen(function* () {
    const entries = yield* hostNative(() => readdir(directory, { withFileTypes: true })).pipe(
      Effect.orElseSucceed(() => undefined)
    )
    if (!entries) return []
    const paths: string[] = []
    for (const entry of entries) {
      if (SKIP_DIRECTORIES.has(entry.name)) continue
      const path = join(directory, entry.name)
      if (entry.isDirectory()) paths.push(...(yield* walkEffect(path)))
      else paths.push(path)
    }
    return paths
  })
}

/** Per-file literal counts across the scan roots. */
export const scanRepositoryEffect = (root: string) =>
  Effect.gen(function* () {
    const counts = new Map<string, string[]>()
    for (const scanRoot of SCAN_ROOTS) {
      for (const path of yield* walkEffect(join(root, scanRoot))) {
        if (!path.endsWith('.css')) continue
        const findings = scanSource(yield* hostNative(() => readFile(path, 'utf8')))
        if (findings.length > 0) counts.set(relative(root, path).split(sep).join('/'), findings)
      }
    }
    return counts
  })

/** Per-file literal counts across the scan roots. */
export function scanRepository(root: string): Promise<Map<string, string[]>> {
  return runHostEffect(scanRepositoryEffect(root))
}

/** One file over its ceiling. */
export interface BaselineOverrun {
  file: string
  allowed: number
  found: number
  findings: readonly string[]
}

/** Files over their ceiling: `{ file, allowed, found, findings }`. */
export function compareToBaseline(
  counts: ReadonlyMap<string, readonly string[]>,
  baseline: Readonly<Record<string, number>>
): BaselineOverrun[] {
  const over: BaselineOverrun[] = []
  for (const [file, findings] of counts) {
    const allowed = baseline[file] ?? 0
    if (findings.length > allowed) over.push({ file, allowed, found: findings.length, findings })
  }
  return over
}

/** Checks (or with `--write-baseline` rewrites) the baseline; succeeds with the exit code. */
export const mainEffect = (root = process.cwd(), argv = process.argv) =>
  Effect.gen(function* () {
    const counts = yield* scanRepositoryEffect(root)
    if (argv.includes('--write-baseline')) {
      const baseline = Object.fromEntries(
        [...counts]
          // The array is built by this call, so sorting it in place is the same
          // result as `toSorted`; the ES2022 library target has no `toSorted`.
          // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([file, f]) => [file, f.length])
      )
      yield* hostNative(() =>
        writeFile(join(root, BASELINE_PATH), `${JSON.stringify(baseline, null, 2)}\n`)
      )
      console.log(`spacing tokens: baseline written for ${counts.size} files`)
      return 0
    }
    const baseline: Record<string, number> = JSON.parse(
      yield* hostNative(() => readFile(join(root, BASELINE_PATH), 'utf8'))
    )
    const over = compareToBaseline(counts, baseline)
    if (over.length === 0) {
      console.log('spacing tokens: no new literal spacing')
      return 0
    }
    for (const { file, allowed, found, findings } of over) {
      console.error(`${file}: ${found} literal spacing values (ceiling ${allowed})`)
      for (const finding of findings) console.error(`  ${finding}`)
    }
    console.error('Use calc(var(--spacing) * n) or a --control-padding-* / --pane-padding-* token.')
    return 1
  })

/** Checks (or with `--write-baseline` rewrites) the baseline; resolves to the exit code. */
export function main(root = process.cwd(), argv = process.argv): Promise<number> {
  return runHostEffect(mainEffect(root, argv))
}

if (import.meta.main)
  await runHostMain(
    mainEffect().pipe(
      Effect.map((code) => {
        process.exitCode = code
      })
    )
  )
