import { expect, test } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { PUBLISH_PACKAGES } from '../release/publish-version.ts'

// Client packages Adea publishes must reach consumers without Effect, in what they ship and in
// what they install. This packs each published package as npm would, then checks the packed
// manifest, the packed sources, and the dependency closure resolved from this workspace.
const root = fileURLToPath(new URL('../..', import.meta.url))
const DEPENDENCY_FIELDS = ['dependencies', 'peerDependencies', 'optionalDependencies'] as const
const EFFECT_NAME = /^(?:effect|@effect\/.+)$/
const EFFECT_IMPORT =
  /(?:from\s+|import\s*\(\s*|import\s+|require\s*\(\s*)['"](?:effect|@effect\/[^'"]+|effect\/[^'"]+)['"]/

type Manifest = Record<(typeof DEPENDENCY_FIELDS)[number], Record<string, string> | undefined> & {
  name: string
  /** Which of the peers are optional, as the manifest records it. */
  peerDependenciesMeta?: Record<string, { optional?: boolean }>
}

function effectDependencies(manifest: Manifest): string[] {
  return DEPENDENCY_FIELDS.flatMap((field) =>
    Object.keys(manifest[field] ?? {})
      .filter((name) => EFFECT_NAME.test(name))
      .map((name) => `${field}: ${name}`)
  )
}

/** Packs `directory` with bun and returns the tarball path; `--ignore-scripts` keeps the build out. */
function pack(directory: string, destination: string): string {
  const result = spawnSync(
    'bun',
    ['pm', 'pack', '--destination', destination, '--ignore-scripts', '--quiet'],
    { cwd: join(root, directory), encoding: 'utf8' }
  )
  if (result.status !== 0) throw new Error(`bun pm pack failed for ${directory}: ${result.stderr}`)
  return result.stdout.trim().split('\n').at(-1) ?? ''
}

function sourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name)
    if (statSync(path).isDirectory()) return sourceFiles(path)
    return /\.[cm]?[jt]sx?$/.test(name) ? [path] : []
  })
}

/**
 * Resolves `name` the way Node does from `from`, a real package directory: each `node_modules`
 * folder from there up to the filesystem root, following symlinks. Null when nothing is installed.
 */
function resolvePackage(name: string, from: string): string | null {
  let directory = from
  for (;;) {
    const candidate = join(directory, 'node_modules', name)
    if (existsSync(join(candidate, 'package.json'))) return realpathSync(candidate)
    const parent = dirname(directory)
    if (parent === directory) return null
    directory = parent
  }
}

/**
 * What a consumer installs with a package: its runtime dependencies and required peers, plus optional
 * dependencies and optional peers when they are present.
 */
function installEdges(manifest: Manifest): { required: string[]; optional: string[] } {
  const meta = manifest.peerDependenciesMeta ?? {}
  const peers = Object.keys(manifest.peerDependencies ?? {})
  return {
    required: [
      ...Object.keys(manifest.dependencies ?? {}),
      ...peers.filter((name) => !meta[name]?.optional),
    ],
    optional: [
      ...Object.keys(manifest.optionalDependencies ?? {}),
      ...peers.filter((name) => meta[name]?.optional),
    ],
  }
}

/**
 * Every package a consumer installs under `manifest`, walking the install edges. A required edge
 * that is not installed here is reported as unresolved; an optional one only when it is present.
 */
function dependencyClosure(
  manifest: Manifest,
  from: string
): { names: string[]; unresolved: string[] } {
  const seen = new Set<string>()
  const unresolved: string[] = []
  const edges = (value: Manifest, origin: string) => {
    const { required, optional } = installEdges(value)
    return [
      ...required.map((name) => ({ name, origin, required: true })),
      ...optional.map((name) => ({ name, origin, required: false })),
    ]
  }
  const pending = edges(manifest, from)
  while (pending.length > 0) {
    const { name, origin, required } = pending.shift() as {
      name: string
      origin: string
      required: boolean
    }
    if (seen.has(name)) continue
    const directory = resolvePackage(name, origin)
    if (!directory) {
      if (required) {
        seen.add(name)
        unresolved.push(name)
      }
      continue
    }
    seen.add(name)
    pending.push(
      ...edges(
        JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as Manifest,
        directory
      )
    )
  }
  return { names: [...seen].toSorted(), unresolved }
}

test.each(PUBLISH_PACKAGES)(
  '%s packs without Effect in its manifest, sources or closure',
  (directory) => {
    const scratch = mkdtempSync(join(tmpdir(), 'adea-packed-closure-'))
    try {
      const tarball = pack(directory, scratch)
      const extract = spawnSync('tar', ['-xzf', tarball, '-C', scratch], { encoding: 'utf8' })
      expect(extract.status, extract.stderr).toBe(0)
      const packed = join(scratch, 'package')
      const manifest = JSON.parse(readFileSync(join(packed, 'package.json'), 'utf8')) as Manifest

      expect({ name: manifest.name, effect: effectDependencies(manifest) }).toEqual({
        name: manifest.name,
        effect: [],
      })

      const offenders = sourceFiles(packed)
        .filter((file) => EFFECT_IMPORT.test(readFileSync(file, 'utf8')))
        .map((file) => file.slice(scratch.length + 1))
      expect(offenders).toEqual([])

      const closure = dependencyClosure(manifest, join(root, directory))
      expect({ name: manifest.name, unresolved: closure.unresolved }).toEqual({
        name: manifest.name,
        unresolved: [],
      })
      expect(closure.names.filter((name) => EFFECT_NAME.test(name))).toEqual([])
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  }
)
