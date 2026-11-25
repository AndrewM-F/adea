// The publish lists must agree with each other.
//
// `@adea-ai/ui` used to be published from this repository. It no longer is: that
// name belongs to the `adea-ai/ui` design system, which publishes it from its
// own repository, and the npm trusted publisher moved with it. Two publishers on
// one package name is not a slower release, it is a lost one.
//
// The removal had to land in three places — the script's `PUBLISH_PACKAGES`, the
// workflow's `paths` filter, and the workflow's build filter — and it drifted:
// the first two were updated and the third kept building a tarball nothing
// consumed. This test is the guard so a fourth list, or a re-added one, fails
// loudly instead.
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { shouldPublishVersion } from './publish-version.mjs'

const root = resolve(import.meta.dir, '..')
const read = (path: string) => readFileSync(resolve(root, path), 'utf8')

/** Packages this repository must never publish or build for release. */
const MOVED_ELSEWHERE = ['@adea-ai/ui']

function scriptPackages(): string[] {
  const source = read('scripts/publish-version.mjs')
  const list = /const PUBLISH_PACKAGES = \[(.*?)\]/.exec(source)
  if (!list) throw new Error('PUBLISH_PACKAGES is no longer a literal list')
  return [...list[1]!.matchAll(/'([^']+)'/g)].map((match) => match[1]!)
}

function workflowPaths(): string[] {
  return [...read('.github/workflows/publish-packages.yml').matchAll(/'(packages\/[^']+)\/\*\*'/g)]
    .map((match) => match[1]!)
    .toSorted()
}

function workflowPushPaths(): string[] {
  const pushPaths = /  push:\n    branches: \[main\]\n    paths:\n((?:      - .+\n)+)/.exec(
    read('.github/workflows/publish-packages.yml')
  )
  if (!pushPaths) throw new Error('main push paths filter is missing')
  return [...pushPaths[1]!.matchAll(/'([^']+)'/g)].map((match) => match[1]!)
}

function workflowBuildFilters(): string[] {
  const source = read('.github/workflows/publish-packages.yml')
  return [...source.matchAll(/vp run orch:([a-z-]+):build\b/g)]
    .map((match) => `@adea-ai/${match[1]!}`)
    .toSorted()
}

/** `packages/audio` -> `@adea-ai/audio`, so the three lists can be compared. */
function toPackageName(relative: string): string {
  return `@adea-ai/${relative.replace(/^packages\//, '')}`
}

describe('publish package lists agree', () => {
  test('a package moved to its own repository appears in none of the three', () => {
    for (const moved of MOVED_ELSEWHERE) {
      const directory = moved.replace('@adea-ai/', '')
      expect(scriptPackages(), `${moved} is back in PUBLISH_PACKAGES`).not.toContain(
        `packages/${directory}`
      )
      expect(workflowPaths(), `${moved} is back in the paths filter`).not.toContain(
        `packages/${directory}`
      )
      expect(workflowBuildFilters(), `${moved} is back in the build filter`).not.toContain(moved)
    }
  })

  test('the script, the paths filter, and the build filter name the same packages', () => {
    const published = scriptPackages().map(toPackageName).toSorted()
    expect(workflowPaths().map(toPackageName)).toEqual(published)
    expect(workflowBuildFilters()).toEqual(published)
  })

  test('runs when the version decision helper changes', () => {
    expect(workflowPushPaths()).toContain('scripts/publish-version.mjs')
  })
})

describe('npm trusted publishing configuration', () => {
  const workflow = read('.github/workflows/publish-packages.yml')

  test('grants OIDC only to the publish job while retaining checkout read access', () => {
    const publishJob = /jobs:\n  publish:[\s\S]*?\n    permissions:\n((?:      [^\n]+\n)+)/.exec(
      workflow
    )
    expect(publishJob, 'publish job is missing job-scoped permissions').not.toBeNull()
    expect(publishJob![1]).toMatch(/id-token:\s*write/)
    expect(publishJob![1]).toMatch(/contents:\s*read/)
    expect(workflow).toMatch(/^    if: github\.ref == 'refs\/heads\/main'$/m)
  })

  test('pins a trusted-publishing-capable npm CLI and configures no token fallback', () => {
    expect(workflow).toMatch(/npm install --global npm@12\.2\.0/)
    expect(workflow).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN|registry-url/)
  })
})

describe('published package version safety', () => {
  test('checks exact registry versions separately from latest and race retries', () => {
    const script = read('scripts/publish-packages.mjs')
    expect(script).toContain('const spec = version ? `${name}@${version}` : name')
    expect(script).toContain("const field = version ? 'version' : 'dist-tags.latest'")
    expect(script).toContain('const exactVersion = await registryVersion(name, version)')
    expect(script).toContain('await registryVersion(name, version)) === version')
  })

  test('skips an exact version even when latest has moved on', () => {
    expect(shouldPublishVersion('0.88.0', '0.88.0', '0.89.0')).toBe(false)
  })

  test('allows a new version that is forward of latest', () => {
    expect(shouldPublishVersion('0.89.1', null, '0.89.0')).toBe(true)
  })

  test('refuses to publish a missing version at or behind latest', () => {
    expect(() => shouldPublishVersion('0.88.1', null, '0.89.0')).toThrow(
      'refusing to publish 0.88.1 because it is below latest 0.89.0'
    )
    expect(() => shouldPublishVersion('0.89.0', null, '0.89.0')).toThrow(
      'refusing to publish 0.89.0 because it matches latest 0.89.0'
    )
  })

  test('fails closed when versions are not stable release versions', () => {
    expect(() => shouldPublishVersion('0.89.1-beta.1', null, '0.89.0')).toThrow(
      'expected a stable three-part version'
    )
  })
})

/** Runs publish-pending.mjs against a fake npm whose registry is `registry` (name -> versions). */
function pending(
  version: string,
  registry: Record<string, { versions: string[]; latest?: string }>,
  fail = ''
) {
  const bin = mkdtempSync(join(tmpdir(), 'publish-pending-'))
  writeFileSync(join(bin, 'registry.json'), JSON.stringify(registry))
  writeFileSync(
    join(bin, 'npm'),
    `#!/usr/bin/env node
const [, , command, spec, field] = process.argv
const registry = require(${JSON.stringify(join(bin, 'registry.json'))})
if (${JSON.stringify(fail)} && spec.startsWith(${JSON.stringify(fail)})) { console.error('npm error code ETIMEDOUT'); process.exit(1) }
const at = spec.lastIndexOf('@')
const [name, version] = at > 0 ? [spec.slice(0, at), spec.slice(at + 1)] : [spec, undefined]
const entry = registry[name]
if (command !== 'view' || !entry || (version && !entry.versions.includes(version))) {
console.error('npm error code E404'); process.exit(1)
}
console.log(field === 'version' ? version : entry.latest ?? '')
`
  )
  chmodSync(join(bin, 'npm'), 0o755)
  const result = spawnSync('node', [resolve(root, 'scripts/publish-pending.mjs'), version], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  })
  return { status: result.status, output: `${result.stdout}${result.stderr}` }
}

describe('CircleCI publish decision covers every published package', () => {
  test('audio published and spatial absent is still pending, so the retry publishes spatial', () => {
    const result = pending('1.2.0', {
      '@adea-ai/audio': { versions: ['1.1.0', '1.2.0'], latest: '1.2.0' },
      '@adea-ai/spatial': { versions: ['1.1.0'], latest: '1.1.0' },
    })
    expect(result.status).toBe(0)
    expect(result.output).toContain('@adea-ai/spatial@1.2.0 is not on npm yet')
    expect(result.output).not.toContain('@adea-ai/audio@1.2.0 is not on npm yet')
  })

  test('nothing is pending once every package has the version, or latest is newer', () => {
    expect(
      pending('1.2.0', {
        '@adea-ai/audio': { versions: ['1.2.0'], latest: '1.2.0' },
        '@adea-ai/spatial': { versions: ['1.2.0'], latest: '1.2.0' },
      }).status
    ).toBe(1)
    expect(
      pending('1.2.0', {
        '@adea-ai/audio': { versions: ['1.2.0'], latest: '1.2.0' },
        '@adea-ai/spatial': { versions: ['1.3.0'], latest: '1.3.0' },
      }).status
    ).toBe(1)
  })

  test('a registry failure counts as pending, so the publish step reports it', () => {
    const result = pending(
      '1.2.0',
      {
        '@adea-ai/audio': { versions: ['1.2.0'], latest: '1.2.0' },
        '@adea-ai/spatial': { versions: ['1.2.0'], latest: '1.2.0' },
      },
      '@adea-ai/spatial'
    )
    expect(result.status).toBe(0)
    expect(result.output).toContain('could not read @adea-ai/spatial@1.2.0')
  })

  test('tag retry, shared-package fallback and final guard use the per-package check', () => {
    const config = read('.circleci/config.yml')
    const pendingProbe = 'node "$pending/publish-pending.mjs" "$v"'
    expect(config).toContain(
      'git rev-parse -q --verify "refs/tags/v$v" >/dev/null && ' + pendingProbe + '; then'
    )
    expect(config).toContain('elif ' + pendingProbe + '; then')
    expect(config).toContain('if ! ' + pendingProbe + '; then')
    expect(config).not.toMatch(/npm view "@adea-ai\/audio/)
    expect(config).toContain(
      'cp scripts/publish-pending.mjs scripts/publish-version.mjs "$pending/"'
    )
  })
})
