import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULT_SCAN_BUDGETS,
  rootScanFingerprint,
  scanDirectoryRoot,
  type ScanCandidate,
} from '../shell/src/dev-runtime/projects/scan'

/** Deterministic fixture repos built per test; no committed fixtures. */
function makeRepo(): string {
  return mkdtempSync(join(tmpdir(), 'adea-project-scan-'))
}

function write(root: string, relative: string, content: string): void {
  const file = join(root, relative)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, content)
}

function names(entries: readonly ScanCandidate[]): string[] {
  return entries.map((entry) => entry.name).toSorted()
}

describe('monorepo scanner (prune-first walker)', () => {
  test('declared npm workspaces enumerate members without descending into packages', async () => {
    const root = makeRepo()
    try {
      write(root, 'package.json', JSON.stringify({ name: 'monorepo', workspaces: ['packages/*'] }))
      write(root, 'packages/app/package.json', JSON.stringify({ name: '@scope/app' }))
      write(root, 'packages/lib/package.json', JSON.stringify({ name: 'lib' }))
      write(root, 'packages/lib/nested/should-not-scan/package.json', '{}')
      const result = await scanDirectoryRoot({ canonicalRoot: root })
      expect(result.partial).toBe(false)
      expect(names(result.entries)).toEqual(['@scope/app', 'lib', 'monorepo'])
      const app = result.entries.find((entry) => entry.name === '@scope/app')!
      expect(app.relativeDir).toBe('packages/app')
      expect(app.manifestPath).toBe('packages/app/package.json')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('lockfiles identify the package manager and scripts stay suggestions', async () => {
    const root = makeRepo()
    try {
      write(root, 'package.json', JSON.stringify({ name: 'root' }))
      write(
        root,
        'apps/cli/package.json',
        JSON.stringify({ name: 'cli', scripts: { build: '', test: '' } })
      )
      write(root, 'pnpm-lock.yaml', '')
      write(root, 'pnpm-workspace.yaml', ['packages:', '  - "apps/*"', ''].join('\n'))
      const result = await scanDirectoryRoot({ canonicalRoot: root })
      expect(names(result.entries)).toEqual(['cli', 'root'])
      const cli = result.entries.find((entry) => entry.name === 'cli')!
      expect(cli.packageManager).toBe('pnpm')
      // Scripts are surfaced as names only; scanning never runs them.
      expect(cli.suggestedScripts).toEqual(['build', 'test'])
      expect(cli.languages).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('bun, yarn, and npm lockfiles each identify their package manager', async () => {
    const managers: ReadonlyArray<[string, string]> = [
      ['bun.lock', 'bun'],
      ['yarn.lock', 'yarn'],
      ['package-lock.json', 'npm'],
    ]
    for (const [lockfile, expected] of managers) {
      const root = makeRepo()
      try {
        // An undeclared root whose package directory carries its own
        // manifest plus lockfile (the prune-first walk stops at the leaf).
        write(root, `pkg/package.json`, JSON.stringify({ name: 'pkg' }))
        write(root, `pkg/${lockfile}`, '')
        const result = await scanDirectoryRoot({ canonicalRoot: root })
        const pkg = result.entries.find((entry) => entry.name === 'pkg')!
        expect(pkg.packageManager).toBe(expected)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    }
  })

  test('cargo workspaces parse declared members and crate names', async () => {
    const root = makeRepo()
    try {
      write(
        root,
        'Cargo.toml',
        ['[workspace]', 'members = [', '  "crates/alpha",', '  "crates/beta",', ']', ''].join('\n')
      )
      write(root, 'crates/alpha/Cargo.toml', '[package]\nname = "alpha"\n')
      write(root, 'crates/beta/Cargo.toml', '[package]\nname = "beta"\n')
      const result = await scanDirectoryRoot({ canonicalRoot: root })
      expect(names(result.entries)).toEqual(['alpha', 'beta'])
      const alpha = result.entries.find((entry) => entry.name === 'alpha')!
      expect(alpha.packageManager).toBe('cargo')
      expect(alpha.languages).toEqual(['rust'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('python uv workspaces parse members and project names', async () => {
    const root = makeRepo()
    try {
      write(
        root,
        'pyproject.toml',
        [
          '[project]',
          'name = "root-py"',
          '',
          '[tool.uv.workspace]',
          'members = ["libs/*"]',
          '',
        ].join('\n')
      )
      write(root, 'libs/tooling/pyproject.toml', '[project]\nname = "tooling"\n')
      const result = await scanDirectoryRoot({ canonicalRoot: root })
      expect(names(result.entries)).toEqual(['root-py', 'tooling'])
      const tooling = result.entries.find((entry) => entry.name === 'tooling')!
      expect(tooling.packageManager).toBe('uv')
      expect(tooling.languages).toEqual(['python'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('undeclared roots descend prune-first, skipping dependency and ignored directories', async () => {
    const root = makeRepo()
    try {
      write(root, 'services/api/package.json', JSON.stringify({ name: 'api' }))
      write(root, 'node_modules/coy/package.json', JSON.stringify({ name: 'coy' }))
      write(root, 'target/debug/junk.txt', 'x')
      write(root, 'skipped/hidden/package.json', JSON.stringify({ name: 'hidden' }))
      write(root, '.gitignore', 'skipped/\n')
      const result = await scanDirectoryRoot({ canonicalRoot: root })
      expect(names(result.entries)).toEqual(['api'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('symlinks are never followed, whatever they point at', async () => {
    const root = makeRepo()
    const outside = makeRepo()
    try {
      write(outside, 'secret/package.json', JSON.stringify({ name: 'outside-secret' }))
      write(root, 'real/package.json', JSON.stringify({ name: 'real' }))
      symlinkSync(join(outside, 'secret'), join(root, 'linked'))
      const result = await scanDirectoryRoot({ canonicalRoot: root })
      expect(names(result.entries)).toEqual(['real'])
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })

  test('a nested .gitignore prunes mid-descent without touching siblings', async () => {
    // Undeclared descent is where nested ignore files bite: services/ is
    // walked, and its OWN .gitignore prunes generated/ while the rule stack
    // inherits downward. The contrast scan proves the fixture would find the
    // generated package without the ignore file.
    const build = (withNestedIgnore: boolean): string => {
      const root = makeRepo()
      if (withNestedIgnore) write(root, 'services/.gitignore', 'generated/\n')
      write(root, 'services/api/package.json', JSON.stringify({ name: 'api' }))
      write(root, 'services/generated/tool/package.json', JSON.stringify({ name: 'tool' }))
      write(root, 'services/other/package.json', JSON.stringify({ name: 'other' }))
      return root
    }
    const pruned = build(true)
    const unpruned = build(false)
    try {
      expect(names((await scanDirectoryRoot({ canonicalRoot: pruned })).entries)).toEqual([
        'api',
        'other',
      ])
      expect(names((await scanDirectoryRoot({ canonicalRoot: unpruned })).entries)).toEqual([
        'api',
        'other',
        'tool',
      ])
    } finally {
      rmSync(pruned, { recursive: true, force: true })
      rmSync(unpruned, { recursive: true, force: true })
    }
  })

  test('malformed manifests surface as diagnostics with fallback names, not failures', async () => {
    const root = makeRepo()
    try {
      write(root, 'package.json', '{broken json')
      const result = await scanDirectoryRoot({ canonicalRoot: root })
      expect(result.entries.length).toBe(1)
      expect(result.entries[0]!.diagnostics).toContain('malformed_manifest')
      expect(result.entries[0]!.name).toBe('.')

      const wsRoot = makeRepo()
      try {
        write(wsRoot, 'pnpm-workspace.yaml', 'packages:\n  - [unclosed\n')
        const wsResult = await scanDirectoryRoot({ canonicalRoot: wsRoot })
        expect(wsResult.diagnostics).toContain('malformed_manifest:pnpm-workspace.yaml')
      } finally {
        rmSync(wsRoot, { recursive: true, force: true })
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('non-object JSON manifests surface as malformed without aborting the scan', async () => {
    for (const content of ['null', '[]', 'false', '42', '"string"']) {
      const root = makeRepo()
      try {
        write(root, 'package.json', content)
        const result = await scanDirectoryRoot({ canonicalRoot: root })
        expect(result.partial).toBe(false)
        expect(result.entries).toHaveLength(1)
        expect(result.entries[0]).toMatchObject({
          name: '.',
          diagnostics: ['malformed_manifest'],
          suggestedScripts: [],
        })
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    }
  })

  test('a malformed JSON member does not hide a valid sibling workspace', async () => {
    const root = makeRepo()
    try {
      write(root, 'package.json', JSON.stringify({ name: 'root', workspaces: ['packages/*'] }))
      write(root, 'packages/bad/package.json', 'null')
      write(root, 'packages/good/package.json', JSON.stringify({ name: 'good' }))
      const result = await scanDirectoryRoot({ canonicalRoot: root })
      expect(result.partial).toBe(false)
      expect(names(result.entries)).toEqual(['bad', 'good', 'root'])
      expect(
        result.entries.find((entry) => entry.relativeDir === 'packages/bad')?.diagnostics
      ).toEqual(['malformed_manifest'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('missing literal workspace members are reported, not silently dropped', async () => {
    const root = makeRepo()
    try {
      write(
        root,
        'package.json',
        JSON.stringify({ name: 'root', workspaces: ['packages/app', 'packages/ghost'] })
      )
      write(root, 'packages/app/package.json', JSON.stringify({ name: 'app' }))
      const result = await scanDirectoryRoot({ canonicalRoot: root })
      expect(result.entries.map((entry) => entry.name)).toContain('app')
      expect(result.diagnostics).toContain('missing_workspace_member:packages/ghost')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('gitignore negations are reported instead of silently over-pruning', async () => {
    const root = makeRepo()
    try {
      write(root, '.gitignore', 'generated/\n!important/generated/\n')
      const result = await scanDirectoryRoot({ canonicalRoot: root })
      expect(result.diagnostics).toContain('gitignore_negation_unsupported:.')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('.gitignore patterns follow git: anchors are relative to their own file', async () => {
    const root = makeRepo()
    try {
      // `/gen` is anchored to the root only; `gen/stage/` in svc/.gitignore means svc/gen/stage.
      write(root, '.gitignore', '/gen\nvendor/**\n')
      write(root, 'gen/x/package.json', JSON.stringify({ name: 'root-gen' }))
      write(root, 'vendor/v/package.json', JSON.stringify({ name: 'vendored' }))
      write(root, 'svc/gen/y/package.json', JSON.stringify({ name: 'svc-gen' }))
      write(root, 'svc/.gitignore', 'gen/stage/\n[ab]-tmp/\n')
      write(root, 'svc/gen/stage/z/package.json', JSON.stringify({ name: 'generated' }))
      write(root, 'svc/gen/keep/package.json', JSON.stringify({ name: 'kept' }))
      write(root, 'svc/a-tmp/package.json', JSON.stringify({ name: 'a-tmp' }))
      write(root, 'svc/c-tmp/package.json', JSON.stringify({ name: 'c-tmp' }))
      const result = await scanDirectoryRoot({ canonicalRoot: root })
      expect(names(result.entries)).toEqual(['c-tmp', 'kept', 'svc-gen'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('hostile .gitignore and workspace globs from an imported repo stay fast', async () => {
    // Both are read from the repository being imported. As regexes these patterns backtrack
    // catastrophically against the long name below; the shared matcher is linear per character.
    const root = makeRepo()
    try {
      const hostile = '*a'.repeat(200) + '*b'
      const longName = 'a'.repeat(250)
      write(
        root,
        'package.json',
        JSON.stringify({ name: 'root', workspaces: [`pkgs/${hostile}`, 'pkgs/*'] })
      )
      write(root, '.gitignore', `${hostile}\n${'**/'.repeat(200)}x\n`)
      write(root, `pkgs/${longName}/package.json`, JSON.stringify({ name: 'long' }))
      const started = performance.now()
      const result = await scanDirectoryRoot({ canonicalRoot: root })
      expect(performance.now() - started).toBeLessThan(2_000)
      expect(names(result.entries)).toEqual(['long', 'root'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('package budgets stop the walk and return partial results with budget_exhausted', async () => {
    const root = makeRepo()
    try {
      write(root, 'package.json', JSON.stringify({ name: 'root', workspaces: ['pkgs/*'] }))
      for (const name of ['one', 'two', 'three'])
        write(root, `pkgs/${name}/package.json`, JSON.stringify({ name }))
      const result = await scanDirectoryRoot({
        canonicalRoot: root,
        budgets: { ...DEFAULT_SCAN_BUDGETS, maxPackages: 2 },
      })
      expect(result.entries.length).toBe(2)
      expect(result.partial).toBe(true)
      expect(result.diagnostics).toContain('budget_exhausted')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('cancellation is honored and returns a partial page marked cancelled', async () => {
    const root = makeRepo()
    try {
      write(root, 'package.json', JSON.stringify({ name: 'root', workspaces: ['pkgs/*'] }))
      for (const name of ['one', 'two', 'three'])
        write(root, `pkgs/${name}/package.json`, JSON.stringify({ name }))
      const result = await scanDirectoryRoot({
        canonicalRoot: root,
        shouldCancel: () => true,
      })
      expect(result.cancelled).toBe(true)
      expect(result.partial).toBe(true)
      expect(result.diagnostics).toContain('cancelled')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('an unreadable root returns root_unreadable instead of throwing', async () => {
    const result = await scanDirectoryRoot({ canonicalRoot: '/nonexistent/adea-scan-root' })
    expect(result.partial).toBe(true)
    expect(result.diagnostics).toContain('root_unreadable')
    expect(result.entries).toEqual([])
  })

  test('fingerprints change when a manifest changes and drive cache invalidation', async () => {
    const root = makeRepo()
    try {
      write(root, 'package.json', JSON.stringify({ name: 'root' }))
      const before = rootScanFingerprint(root)
      write(root, 'package.json', JSON.stringify({ name: 'root', workspaces: ['x/*'] }))
      // Force a distinct mtime; size changed too, so both signals agree.
      utimesSync(join(root, 'package.json'), new Date(), new Date(Date.now() + 2000))
      const after = rootScanFingerprint(root)
      expect(after).not.toBe(before)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
