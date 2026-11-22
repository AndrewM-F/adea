import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// The pin matrix for the client/server contract packages. Versions are read from the manifests and
// the lockfile rather than hardcoded: the test asserts that Effect is pinned exactly and that each
// shared contract package resolves to one version across the workspace.
const root = fileURLToPath(new URL('..', import.meta.url))

const MANIFESTS = ['apps/web', 'apps/desktop', 'packages/api-client'] as const
const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
] as const
const CONTRACT_PACKAGES = [
  '@adea-ai/contracts',
  '@adea-ai/sdk',
  '@adea-ai/runtime-gateway-protocol',
] as const
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

type Manifest = Partial<Record<(typeof DEPENDENCY_FIELDS)[number], Record<string, string>>>

const manifests = new Map(
  MANIFESTS.map((directory) => [
    directory,
    JSON.parse(readFileSync(`${root}${directory}/package.json`, 'utf8')) as Manifest,
  ])
)

/** Each manifest's declared spec for a package, keyed by manifest directory. */
function declaredSpecs(name: string): Map<string, string> {
  const specs = new Map<string, string>()
  for (const [directory, manifest] of manifests) {
    for (const field of DEPENDENCY_FIELDS) {
      const spec = manifest[field]?.[name]
      if (spec !== undefined) specs.set(directory, spec)
    }
  }
  return specs
}

/** Every version the lockfile resolves for a package name, hoisted or nested. */
function lockedVersions(name: string): Set<string> {
  const lock = Bun.JSONC.parse(readFileSync(`${root}bun.lock`, 'utf8')) as {
    packages: Record<string, [string, ...unknown[]]>
  }
  const versions = new Set<string>()
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (key !== name && !key.endsWith(`/${name}`)) continue
    const resolved = entry[0]
    if (!resolved.startsWith(`${name}@`)) continue
    versions.add(resolved.slice(name.length + 1))
  }
  return versions
}

test('effect is pinned exactly in every manifest that declares it', () => {
  const specs = declaredSpecs('effect')
  expect([...specs.keys()]).toContain('apps/web')
  for (const spec of specs.values()) expect(spec).toMatch(EXACT_VERSION)
})

test('the lockfile resolves effect to the exact version the web app pins', () => {
  const [pinned] = [...declaredSpecs('effect').values()]
  expect(lockedVersions('effect')).toEqual(new Set([pinned!]))
})

for (const name of CONTRACT_PACKAGES) {
  test(`${name} resolves to one version across the workspace`, () => {
    const specs = declaredSpecs(name)
    expect(specs.size).toBeGreaterThan(0)
    expect(new Set(specs.values()).size).toBe(1)
    for (const spec of specs.values()) expect(spec).toMatch(EXACT_VERSION)
    expect(lockedVersions(name)).toEqual(new Set([[...specs.values()][0]!]))
  })
}
