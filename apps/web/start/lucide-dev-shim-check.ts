import { readFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { parse } from '@babel/parser'
import type { GraphCheckContext, LinkedImport } from '@adea-ai/ui/vite'

export interface LucideImportRequirement {
  file: string
  names: string[]
}

/** The named `@lucide/solid` icons each linked shared UI module needs from the dev shim. */
export function lucideImportRequirements(linked: LinkedImport[]): LucideImportRequirement[] {
  const imports = new Map<string, Set<string>>()
  for (const { file, selection } of linked) {
    if (selection.kind === 'all' || selection.kind === 'side-effect') {
      const reason = selection.kind === 'all' ? 'opaque or namespace' : 'side-effect-only'
      throw new Error(
        `[adea-lucide-dev-shim] ${reason} runtime import of '@lucide/solid' (or the legacy 'lucide-solid') in ${file}; use named icon imports so the dev shim can be checked without loading the full catalogue`
      )
    }
    if (selection.kind !== 'named') continue
    const names = imports.get(file) ?? new Set<string>()
    for (const name of selection.names) names.add(name)
    imports.set(file, names)
  }
  return [...imports]
    .map(([file, names]) => ({ file, names: [...names].toSorted() }))
    .toSorted((left, right) => left.file.localeCompare(right.file))
}

export function missingLucideDevShimExports(
  imports: LucideImportRequirement[],
  shimSource: string
): LucideImportRequirement[] {
  const shimExports = new Set<string>()
  const shim = parse(shimSource, { sourceType: 'module', plugins: ['jsx'] })
  for (const statement of shim.program.body) {
    if (
      statement.type !== 'ExportNamedDeclaration' ||
      !/^(?:@lucide\/solid|lucide-solid)\/icons\//u.test(statement.source?.value ?? '')
    )
      continue
    for (const element of statement.specifiers) {
      if (element.type === 'ExportSpecifier') {
        shimExports.add(
          element.exported.type === 'Identifier' ? element.exported.name : element.exported.value
        )
      }
    }
  }

  return imports
    .map(({ file, names }) => ({
      file,
      names: names.filter((name) => !shimExports.has(name)).toSorted(),
    }))
    .filter(({ names }) => names.length > 0)
    .toSorted((left, right) => left.file.localeCompare(right.file))
}

export function assertLucideDevShimCoverage(
  imports: LucideImportRequirement[],
  shimSource: string,
  repositoryRoot?: string
): void {
  const missing = missingLucideDevShimExports(imports, shimSource)
  if (missing.length === 0) return

  const details = missing
    .map(({ file, names }) => {
      const displayPath = repositoryRoot
        ? relative(repositoryRoot, file).replaceAll('\\', '/')
        : file
      return `  ${displayPath}: ${names.join(', ')}`
    })
    .join('\n')
  throw new Error(
    `[adea-lucide-dev-shim] missing named exports from the dev shim:\n${details}\n` +
      'Add direct icon exports to apps/web/start/lucide-solid-dev-shim.jsx.'
  )
}

const lucideDevShimPath = (webRoot: string) => resolve(webRoot, 'start/lucide-solid-dev-shim.jsx')

/**
 * The dev server aliases `@lucide/solid` to the curated shim, so every icon the
 * linked shared UI graph names must be one of its exports. The older
 * `lucide-solid` spelling is checked against the same shim. Builds use the real
 * package and skip the check.
 */
export function lucideDevShimCheck(webRoot: string) {
  return async ({ command, repositoryRoot, linkedImports }: GraphCheckContext) => {
    if (command !== 'serve') return
    // Both spellings are in circulation: published shared UI imports
    // `@lucide/solid`, while app and test sources may still import the older
    // `lucide-solid` name. Either graph must be covered by the one shim.
    const requirements = [
      ...lucideImportRequirements(await linkedImports('@lucide/solid')),
      ...lucideImportRequirements(await linkedImports('lucide-solid')),
    ]
    assertLucideDevShimCoverage(
      requirements,
      readFileSync(lucideDevShimPath(webRoot), 'utf8'),
      repositoryRoot
    )
  }
}
