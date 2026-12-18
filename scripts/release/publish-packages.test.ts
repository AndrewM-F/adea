// Protect the GitLab shared-package publisher and its public package boundary.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { isFirstPublishRefusal, PUBLISH_PACKAGES, shouldPublishVersion } from './publish-version.ts'

const root = resolve(import.meta.dir, '../..')
const read = (path: string) => readFileSync(resolve(root, path), 'utf8')

function gitlabPublishJob() {
  const job = /^publish:\n((?: +[^\n]*\n|\n)*)/m.exec(read('.gitlab-ci.yml'))?.[1]
  if (!job) throw new Error('GitLab publish job is missing')
  return job
}

describe('GitLab shared package publishing contract', () => {
  const job = gitlabPublishJob()

  test('preserves the public app-sdk/audio/spatial boundary and excludes the shared UI package', () => {
    expect(PUBLISH_PACKAGES.toSorted()).toEqual([
      'packages/app-sdk',
      'packages/audio',
      'packages/spatial',
    ])
  })

  test('plans from the pipeline commit without depending on an Adea desktop release', () => {
    expect(job).toMatch(/^  needs: \[\]$/m)
    expect(job).not.toMatch(/release-out\/released\.json|git checkout|publish-pending\.ts/)
  })

  test('builds and publishes the same pending-package plan', () => {
    expect(job).toContain('export NPM_PUBLICATION_PLAN=')
    expect(job).toContain('node scripts/release/publish-build-plan.ts plan "$NPM_PUBLICATION_PLAN"')
    expect(job).toContain(
      'node scripts/release/publish-build-plan.ts build "$NPM_PUBLICATION_PLAN"'
    )
    expect(job).toContain('bun scripts/release/publish-packages.ts')
    const script = read('scripts/release/publish-packages.ts')
    expect(script).toContain('plan: string | undefined = process.env.NPM_PUBLICATION_PLAN')
    expect(script).toContain('readBuildPlan(repoRoot, plan)')
  })

  test('inherits GitLab trusted publishing and main-branch admission without local overrides', () => {
    expect(job).toMatch(/^  extends: \.release-publish$/m)
    expect(job).not.toMatch(/^  (rules|only|except|id_tokens):/m)
    expect(job).not.toMatch(/\b(?:NPM_TOKEN|NODE_AUTH_TOKEN|registry-url)\b/)
    expect(job).toContain('NPM_ID_TOKEN')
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
    expect(script).toContain('const exactVersion = yield* registryVersion(name, version)')
    expect(script).toContain('(yield* registryVersion(name, version)) === version')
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
