// Protect the GitLab shared-package publisher and its public package boundary.
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { isFirstPublishRefusal, PUBLISH_PACKAGES, shouldPublishVersion } from './publish-version.ts'

const root = resolve(import.meta.dir, '../..')
const read = (path: string) => readFileSync(resolve(root, path), 'utf8')

function gitlabPublishJob() {
  const job = /^publish:\n((?: +[^\n]*\n|\n)*)/m.exec(read('.gitlab-ci.yml'))?.[1]
  if (!job) throw new Error('GitLab publish job is missing')
  return job
}

function fallbackBuildPackages(job: string) {
  return [...job.matchAll(/bun run --cwd (packages\/[a-z-]+) build\b/g)].map((match) => match[1]!)
}

describe('GitLab shared package publishing contract', () => {
  const job = gitlabPublishJob()

  test('preserves the public app-sdk/audio/spatial boundary and excludes the shared UI package', () => {
    expect(PUBLISH_PACKAGES.toSorted()).toEqual([
      'packages/app-sdk',
      'packages/audio',
      'packages/spatial',
    ])
    // The fallback build only runs for releases cut before publish-build-plan.ts existed, which
    // published audio and spatial alone; newer releases build from the plan.
    expect(fallbackBuildPackages(job).toSorted()).toEqual(['packages/audio', 'packages/spatial'])
  })

  test('selects the exact release and runs the same version guard before publishing', () => {
    expect(job).toContain('needs: [release]')
    expect(job).toContain('release-out/released.json')
    expect(job).toContain('git checkout -q "$sha"')
    expect(job).toContain(
      'cp scripts/release/publish-pending.ts scripts/release/publish-version.ts'
    )
    expect(job).toContain('node "$TMP/publish-pending.ts" "$v"')
  })

  test('builds and publishes the same pending-package plan', () => {
    expect(job).toContain('export NPM_PUBLICATION_PLAN=')
    expect(job).toContain('node scripts/release/publish-build-plan.ts plan "$NPM_PUBLICATION_PLAN"')
    expect(job).toContain(
      'node scripts/release/publish-build-plan.ts build "$NPM_PUBLICATION_PLAN"'
    )
    expect(job).toContain('bun scripts/release/publish-packages.ts')
    expect(read('scripts/release/publish-packages.ts')).toContain(
      'readBuildPlan(repoRoot, process.env.NPM_PUBLICATION_PLAN)'
    )
  })

  test('inherits GitLab trusted publishing and main-branch admission without local overrides', () => {
    expect(job).toMatch(/^  extends: \.release-publish$/m)
    expect(job).not.toMatch(/^  (rules|only|except|id_tokens):/m)
    expect(job).not.toMatch(/\b(?:NPM_TOKEN|NODE_AUTH_TOKEN|registry-url)\b/)
  })

  test('pins a trusted-publishing-capable npm CLI', () => {
    expect(job).toMatch(/npm install --prefix .* npm@12\.2\.0/)
  })
})

describe('published package version safety', () => {
  test('checks exact registry versions separately from latest and race retries', () => {
    const script = read('scripts/release/publish-packages.ts')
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

/** Runs publish-pending.ts against a fake npm whose registry is `registry` (name -> versions). */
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
  const result = spawnSync('node', [resolve(root, 'scripts/release/publish-pending.ts'), version], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  })
  return { status: result.status, output: `${result.stdout}${result.stderr}` }
}

describe('first publish of a new package', () => {
  test('a refused first publish is skipped, so the release stays green until the manual publish', () => {
    expect(isFirstPublishRefusal(null, 'npm error code E404\nnpm error 404 Not Found - PUT')).toBe(
      true
    )
    expect(isFirstPublishRefusal(null, 'npm error code ENEEDAUTH')).toBe(true)
    expect(isFirstPublishRefusal(undefined, 'npm error code E403')).toBe(true)
  })

  test('a package already on npm still fails loudly', () => {
    expect(isFirstPublishRefusal('0.154.0', 'npm error code E404')).toBe(false)
    expect(isFirstPublishRefusal(null, 'npm error code ETIMEDOUT')).toBe(false)
  })
})

describe('GitLab publish decision covers every published package', () => {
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
        '@adea-ai/app-sdk': { versions: ['1.2.0'], latest: '1.2.0' },
        '@adea-ai/audio': { versions: ['1.2.0'], latest: '1.2.0' },
        '@adea-ai/spatial': { versions: ['1.2.0'], latest: '1.2.0' },
      }).status
    ).toBe(1)
    expect(
      pending('1.2.0', {
        '@adea-ai/app-sdk': { versions: ['1.2.0'], latest: '1.2.0' },
        '@adea-ai/audio': { versions: ['1.2.0'], latest: '1.2.0' },
        '@adea-ai/spatial': { versions: ['1.3.0'], latest: '1.3.0' },
      }).status
    ).toBe(1)
  })

  test('a registry failure counts as pending, so the publish step reports it', () => {
    const result = pending(
      '1.2.0',
      {
        '@adea-ai/app-sdk': { versions: ['1.2.0'], latest: '1.2.0' },
        '@adea-ai/audio': { versions: ['1.2.0'], latest: '1.2.0' },
        '@adea-ai/spatial': { versions: ['1.2.0'], latest: '1.2.0' },
      },
      '@adea-ai/spatial'
    )
    expect(result.status).toBe(0)
    expect(result.output).toContain('could not read @adea-ai/spatial@1.2.0')
  })

  test('tag retry, shared-package fallback and final guard use the per-package check', () => {
    const config = read('.gitlab-ci.yml')
    const pendingProbe = 'node "$TMP/publish-pending.ts" "$v"'
    expect(config).toContain(
      'git rev-parse -q --verify "refs/tags/v$v" >/dev/null && ' + pendingProbe + '; then'
    )
    expect(config).toContain('elif ' + pendingProbe + '; then')
    expect(config).toContain('if ! ' + pendingProbe + '; then')
    expect(config).not.toMatch(/npm view "@adea-ai\/audio/)
    expect(config).toContain(
      'cp scripts/release/publish-pending.ts scripts/release/publish-version.ts "$TMP/"'
    )
  })
})
