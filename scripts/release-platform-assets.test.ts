import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  platformAssetNames,
  fileIdentity,
  writePlatformManifest,
  validateCachedPlatform,
  reusePlatform,
  runPlatformStaging,
} from './release-platform-assets.mjs'
const identity = {
  tag: 'v2026.10.26',
  sourceSha: 'a'.repeat(40),
  workflowSha: 'b'.repeat(40),
  runId: '123',
  runAttempt: 2,
}
test('Windows GNU tar keeps drive-letter archives local without changing other platforms', () => {
  const workflow = readFileSync('.github/workflows/release-assets.yml', 'utf8')
  expect(workflow).toContain(
    'if [[ "${{ runner.os }}" == Windows ]] && tar --version | grep -q \'GNU tar\'; then'
  )
  expect(workflow).toContain('export TAR_OPTIONS="${TAR_OPTIONS:+$TAR_OPTIONS }--force-local"')
  const qualification = workflow.split(
    '- name: Install and launch actual shipped payload with native renderer evidence'
  )[1]
  expect(qualification).toContain('export TAR_OPTIONS="${TAR_OPTIONS:+$TAR_OPTIONS }--force-local"')
})

test('native failures retain only their bounded diagnostic log, not a qualifying receipt', () => {
  const workflow = readFileSync('.github/workflows/release-assets.yml', 'utf8')
  const failure = workflow
    .split('- name: Retain bounded native failure diagnostics')[1]
    .split('\n  publish:')[0]
  expect(failure).toContain('if: ${{ failure() && !cancelled() }}')
  expect(failure).toContain(
    'path: ${{ runner.temp }}/receipts/installer-test-${{ matrix.platform }}.json.log'
  )
  expect(failure).toContain('if-no-files-found: ignore')
  expect(failure).not.toContain('receipts/*')
})

const gnuTar = spawnSync('tar', ['--version'], { encoding: 'utf8' })
test.skipIf(gnuTar.status !== 0 || !gnuTar.stdout.includes('GNU tar'))(
  'GNU tar archives and reads a colon filename locally through inherited TAR_OPTIONS',
  () => {
    const directory = mkdtempSync(join(tmpdir(), 'adea-tar-colon-'))
    try {
      writeFileSync(join(directory, 'payload.txt'), 'owned fixture')
      // No remote-mode negative probe: every tar invocation is explicitly local.
      const env = { ...process.env, TAR_OPTIONS: '--force-local' }
      const created = spawnSync('tar', ['-cf', 'D:payload.tar', 'payload.txt'], {
        cwd: directory,
        env,
        encoding: 'utf8',
      })
      expect({ status: created.status, stderr: created.stderr }).toMatchObject({ status: 0 })
      const extracted = spawnSync('tar', ['-xOf', 'D:payload.tar', 'payload.txt'], {
        cwd: directory,
        env,
        encoding: 'utf8',
      })
      expect(extracted.status).toBe(0)
      expect(extracted.stdout).toBe('owned fixture')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }
)
test('same-run retry reuses only exact source payload bytes, not stale identity or a replaced file', () => {
  const directory = mkdtempSync(join(tmpdir(), 'adea-payload-fixture-'))
  try {
    for (const name of platformAssetNames(identity.tag, 'windows-x64', true))
      writeFileSync(join(directory, name), 'fixture ' + name)
    const manifest = writePlatformManifest(
      directory,
      { ...identity, runAttempt: 1 },
      'windows-x64',
      true
    )
    expect(validateCachedPlatform(directory, manifest, identity, 'windows-x64', true)).toBe(true)
    expect(() =>
      validateCachedPlatform(
        directory,
        manifest,
        { ...identity, sourceSha: 'c'.repeat(40) },
        'windows-x64',
        true
      )
    ).toThrow('identity')
    expect(() =>
      validateCachedPlatform(
        directory,
        manifest,
        { ...identity, runId: '124' },
        'windows-x64',
        true
      )
    ).toThrow('identity')
    writeFileSync(join(directory, manifest.assets[0].name), 'replaced')
    expect(() =>
      validateCachedPlatform(directory, manifest, identity, 'windows-x64', true)
    ).toThrow('bytes')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
test('partial published payload never falls through to a conflicting rebuild', () => {
  const directory = mkdtempSync(join(tmpdir(), 'adea-payload-fixture-'))
  try {
    const names = platformAssetNames(identity.tag, 'linux-x64', true)
    expect(() =>
      reusePlatform(
        directory,
        identity,
        'linux-x64',
        true,
        () => ({ assets: [{ name: names[0] }] }),
        () => {
          throw new Error('must not download')
        }
      )
    ).toThrow('Partial immutable payload')
    expect(reusePlatform(directory, identity, 'linux-x64', true, () => ({ assets: [] }))).toBe(
      false
    )
    expect(
      reusePlatform(directory, identity, 'linux-x64', false, () => {
        throw new Error('must not call GitHub')
      })
    ).toBe(false)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
test('complete published payload is reused only after every downloaded digest matches', () => {
  const directory = mkdtempSync(join(tmpdir(), 'adea-payload-fixture-'))
  const fixtures = mkdtempSync(join(tmpdir(), 'adea-payload-source-'))
  const temporary: string[] = []
  try {
    const names = platformAssetNames(identity.tag, 'linux-x64', true)
    for (const name of names) writeFileSync(join(fixtures, name), 'fixture ' + name)
    const assets = names.map((name) => fileIdentity(fixtures, name))
    const download = (_tag: string, files: string[], target: string) => {
      temporary.push(target)
      for (const name of files)
        writeFileSync(join(target, name), readFileSync(join(fixtures, name)))
    }
    expect(
      reusePlatform(directory, identity, 'linux-x64', true, () => ({ assets }), download)
    ).toBe(true)
    expect(
      JSON.parse(readFileSync(join(directory, 'platform-assets-linux-x64.json'), 'utf8')).assets
    ).toEqual(assets)
  } finally {
    for (const path of [directory, fixtures, ...temporary])
      rmSync(path, { recursive: true, force: true })
  }
})

test('staging entry point enforces CI identity and supports immutable manifest retry', () => {
  const directory = mkdtempSync(join(tmpdir(), 'adea-stage-cli-'))
  const savedArgv = process.argv
  const keys = [
    'GITHUB_ACTIONS',
    'RELEASE_TAG',
    'SOURCE_SHA',
    'WORKFLOW_SHA',
    'GITHUB_RUN_ID',
    'GITHUB_RUN_ATTEMPT',
    'GITHUB_OUTPUT',
    'PUBLISH_RELEASE',
  ]
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
  try {
    process.env.GITHUB_ACTIONS = 'false'
    expect(() => runPlatformStaging()).toThrow('only in GitHub Actions')
    Object.assign(process.env, {
      GITHUB_ACTIONS: 'true',
      RELEASE_TAG: identity.tag,
      SOURCE_SHA: identity.sourceSha,
      WORKFLOW_SHA: identity.workflowSha,
      GITHUB_RUN_ID: identity.runId,
      GITHUB_RUN_ATTEMPT: '2',
      GITHUB_OUTPUT: join(directory, 'output'),
      PUBLISH_RELEASE: 'false',
    })
    for (const name of platformAssetNames(identity.tag, 'linux-x64', false))
      writeFileSync(join(directory, name), 'fixture ' + name)
    process.argv = ['bun', 'fixture', 'manifest', 'linux-x64', directory]
    runPlatformStaging()
    process.argv = ['bun', 'fixture', 'reuse', 'linux-x64', directory]
    runPlatformStaging()
    expect(readFileSync(join(directory, 'output'), 'utf8')).toContain('reused=true')
    process.argv = ['bun', 'fixture', 'invalid', 'linux-x64', directory]
    expect(() => runPlatformStaging()).toThrow('Expected reuse or manifest')
  } finally {
    process.argv = savedArgv
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    rmSync(directory, { recursive: true, force: true })
  }
})
