import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { installedAssets } from './release-policy.mjs'
import { githubApi } from './release-control.mjs'
import { validateNativeIdentity } from './test-desktop-release-install.mjs'

export function platformAssetNames(tag, platform, publish) {
  return [
    ...installedAssets(tag, platform),
    ...(platform === 'macos-arm64' && publish
      ? [`Adea-${tag}-macos-arm64-update.tar.zst`, 'latest.json']
      : []),
  ]
}
export function fileIdentity(directory, name) {
  const bytes = readFileSync(join(directory, name))
  return {
    name,
    size: bytes.length,
    digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
  }
}
export function validateCachedPlatform(directory, manifest, identity, platform, publish) {
  validateNativeIdentity(identity)
  if (
    manifest.schema !== 1 ||
    manifest.platform !== platform ||
    manifest.publish !== publish ||
    ['tag', 'sourceSha', 'workflowSha', 'runId'].some(
      (field) => manifest[field] !== identity[field]
    ) ||
    !Number.isSafeInteger(manifest.runAttempt) ||
    manifest.runAttempt < 1 ||
    manifest.runAttempt > identity.runAttempt
  )
    throw new Error('Cached payload identity mismatch')
  const expected = platformAssetNames(identity.tag, platform, publish)
  if (manifest.assets?.length !== expected.length) throw new Error('Incomplete cached payload')
  for (const name of expected) {
    const matches = manifest.assets.filter((asset) => asset.name === name)
    const actual = fileIdentity(directory, name)
    if (
      matches.length !== 1 ||
      actual.size < 1 ||
      matches[0].size !== actual.size ||
      matches[0].digest !== actual.digest
    )
      throw new Error(`Cached payload bytes mismatch: ${name}`)
  }
  return true
}
export function writePlatformManifest(directory, identity, platform, publish) {
  validateNativeIdentity(identity)
  const manifest = {
    schema: 1,
    ...identity,
    platform,
    publish,
    assets: platformAssetNames(identity.tag, platform, publish).map((name) =>
      fileIdentity(directory, name)
    ),
  }
  validateCachedPlatform(directory, manifest, identity, platform, publish)
  writeFileSync(
    join(directory, `platform-assets-${platform}.json`),
    JSON.stringify(manifest, null, 2) + '\n'
  )
  return manifest
}
export function reusePlatform(
  directory,
  identity,
  platform,
  publish,
  api = githubApi,
  download = (tag, names, target) => {
    execFileSync(
      'gh',
      [
        'release',
        'download',
        tag,
        '--repo',
        process.env.GITHUB_REPOSITORY,
        ...names.flatMap((name) => ['--pattern', name]),
        '--dir',
        target,
      ],
      { stdio: 'inherit' }
    )
  }
) {
  mkdirSync(directory, { recursive: true })
  const cached = join(directory, `platform-assets-${platform}.json`)
  if (existsSync(cached))
    return validateCachedPlatform(
      directory,
      JSON.parse(readFileSync(cached, 'utf8')),
      identity,
      platform,
      publish
    )
  if (!publish) return false
  const release = api(`repos/${process.env.GITHUB_REPOSITORY}/releases/tags/${identity.tag}`)
  if (!release) throw new Error('Published release missing')
  const names = platformAssetNames(identity.tag, platform, true)
  const found = names.filter((name) => release.assets.some((asset) => asset.name === name))
  if (!found.length) return false
  if (found.length !== names.length)
    throw new Error(
      'Partial immutable payload: rerun the original producer to reuse its retained payload artifact'
    )
  const temporary = mkdtempSync(join(tmpdir(), 'adea-release-reuse-'))
  download(identity.tag, names, temporary)
  for (const name of names) {
    const uploaded = release.assets.filter((asset) => asset.name === name)
    const actual = fileIdentity(temporary, name)
    if (
      uploaded.length !== 1 ||
      actual.size < 1 ||
      uploaded[0].size !== actual.size ||
      uploaded[0].digest !== actual.digest
    )
      throw new Error(`Published payload digest mismatch: ${name}`)
    copyFileSync(join(temporary, name), join(directory, name))
  }
  writePlatformManifest(directory, identity, platform, publish)
  return true
}
export function runPlatformStaging() {
  if (process.env.GITHUB_ACTIONS !== 'true')
    throw new Error('Payload staging runs only in GitHub Actions')
  const [command, platform, directoryArg] = process.argv.slice(2)
  const directory = resolve(directoryArg)
  const identity = {
    tag: process.env.RELEASE_TAG,
    sourceSha: process.env.SOURCE_SHA,
    workflowSha: process.env.WORKFLOW_SHA,
    runId: process.env.GITHUB_RUN_ID,
    runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT),
  }
  validateNativeIdentity(identity)
  const publish = process.env.PUBLISH_RELEASE === 'true'
  if (command === 'reuse') {
    const reused = reusePlatform(directory, identity, platform, publish)
    appendFileSync(process.env.GITHUB_OUTPUT, `reused=${reused}\n`)
  } else if (command === 'manifest') writePlatformManifest(directory, identity, platform, publish)
  else throw new Error('Expected reuse or manifest')
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  runPlatformStaging()
