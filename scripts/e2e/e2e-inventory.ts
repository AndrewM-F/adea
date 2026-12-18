// The E2E lane's specs: every `*.spec.ts` under apps/web/e2e, found when the lane runs, so a new
// spec (or one the test-suite overlay adds, such as the tour/ walk) runs the night it lands without
// anyone listing it. None is left out: E2E_NOT_IN_LANE once named 42 specs that never ran, and
// scripts/checks/test-suite-boundary.test.ts keeps it empty.
import { readdirSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { Effect } from 'effect'
import { hostSync, runHostSync } from '../tooling/host-effect.ts'

const E2E_DIR = 'apps/web/e2e'

/** Specs the lane does not run, each with why. Empty, and kept empty. */
export const E2E_NOT_IN_LANE: Readonly<Record<string, string>> = {}

/** Every spec file under apps/web/e2e, as repository paths, sorted. Snapshot folders hold none. */
export const e2eSpecFilesEffect = (root = '.') =>
  hostSync(() => {
    const dir = resolve(root, E2E_DIR)
    const specs = readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.spec.ts'))
      .map((entry) =>
        relative(resolve(root), join(entry.parentPath, entry.name)).replaceAll('\\', '/')
      )
    // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target
    return specs.sort()
  })

/** Every spec file under apps/web/e2e, as repository paths, sorted. Snapshot folders hold none. */
export function e2eSpecFiles(root = '.'): string[] {
  return runHostSync(e2eSpecFilesEffect(root))
}

/** The specs the E2E lane runs: every spec file except those E2E_NOT_IN_LANE names. */
export const e2eLaneSpecsEffect = (root = '.') =>
  e2eSpecFilesEffect(root).pipe(
    Effect.map((specs) => specs.filter((spec) => !(spec in E2E_NOT_IN_LANE)))
  )

/** The specs the E2E lane runs: every spec file except those E2E_NOT_IN_LANE names. */
export function e2eLaneSpecs(root = '.'): string[] {
  return runHostSync(e2eLaneSpecsEffect(root))
}
