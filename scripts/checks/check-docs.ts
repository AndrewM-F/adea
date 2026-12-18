// Docs lint: the specs stay reachable, linked, and listed.
//
// Per-module specs only stay useful if nothing can quietly orphan them: a moved
// file leaves dead links, and a spec nobody is routed to is a page that silently
// rots. This check keeps three promises:
//
// 1. every relative link between tracked docs resolves to a file,
// 2. the spec directory has no orphan (every spec is listed in the AGENTS.md
//    router table), and
// 3. every spec the router names exists.
//
// `scripts/checks/docs-boundary.test.ts` runs it in the validation lane.

import { Effect } from 'effect'
import { readFile, readdir } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'

import { HostOperationFailure, hostNative, runHostEffect } from '../tooling/host-effect.ts'

/** Docs the check reads: the router plus every markdown file it indexes. */
const DOC_ROOTS: readonly string[] = [
  'docs',
  'README.md',
  'apps/desktop/README.md',
  'CONTRIBUTING.md',
]
export const SPEC_DIRECTORY = 'docs/specs'
export const ROUTER = 'AGENTS.md'

const MARKDOWN_LINK = /\[[^\]]*\]\(([^)]+)\)/g

/** A markdown file and the relative link in it that resolves to nothing. */
export interface BrokenLink {
  readonly file: string
  readonly target: string
}

/** The specs on disk the router omits, and the specs the router names that are not on disk. */
export interface SpecCoverage {
  readonly orphaned: string[]
  readonly missing: string[]
}

function markdownFilesEffect(
  root: string,
  directory: string
): Effect.Effect<string[], HostOperationFailure> {
  return Effect.gen(function* () {
    const files: string[] = []
    const entries = yield* hostNative(() => readdir(join(root, directory), { withFileTypes: true }))
    for (const entry of entries) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        files.push(...(yield* markdownFilesEffect(root, path)))
      } else if (entry.name.endsWith('.md')) {
        files.push(path.split(sep).join('/'))
      }
    }
    return files
  })
}

function isExternal(target: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('#')
}

/** Every relative link target that does not resolve to a file. */
export const brokenLinksEffect = (root: string) =>
  Effect.gen(function* () {
    const broken: BrokenLink[] = []
    for (const docRoot of DOC_ROOTS) {
      const files = docRoot.endsWith('.md') ? [docRoot] : yield* markdownFilesEffect(root, docRoot)
      for (const file of files) {
        const source = yield* hostNative(() => readFile(join(root, file), 'utf8'))
        for (const match of source.matchAll(MARKDOWN_LINK)) {
          const target = match[1].trim()
          if (isExternal(target)) continue
          const path = target.split('#')[0]
          if (path.length === 0) continue
          const resolved = resolve(join(root, dirname(file)), path)
          const readable = yield* hostNative(() => readFile(resolved)).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false)
          )
          if (!readable) broken.push({ file, target })
        }
      }
    }
    return broken
  })

/** Every relative link target that does not resolve to a file. */
export function brokenLinks(root: string): Promise<BrokenLink[]> {
  return runHostEffect(brokenLinksEffect(root))
}

/** The spec files on disk and the spec paths the router table names. */
export const specCoverageEffect = (root: string) =>
  Effect.gen(function* () {
    const specs = [...(yield* markdownFilesEffect(root, SPEC_DIRECTORY))]
    // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target
    specs.sort()
    const router = yield* hostNative(() => readFile(join(root, ROUTER), 'utf8'))
    const routed = [...router.matchAll(/docs\/specs\/[a-z0-9-]+\.md/g)].map((match) => match[0])
    const unique = [...new Set(routed)]
    // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target
    unique.sort()

    return {
      orphaned: specs.filter((spec) => !unique.includes(spec)),
      missing: unique.filter((spec) => !specs.includes(spec)),
    } satisfies SpecCoverage
  })

/** The spec files on disk and the spec paths the router table names. */
export function specCoverage(root: string): Promise<SpecCoverage> {
  return runHostEffect(specCoverageEffect(root))
}
