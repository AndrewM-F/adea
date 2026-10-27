import { validateRendererEvidence } from './desktop-renderer-probe.mjs'
export const PLATFORMS = ['macos-arm64', 'windows-x64', 'linux-x64']
const calendarTag = /^v[2-9]\d{3}\.\d{1,2}\.\d{1,2}$/
const devPattern = /^v\d+\.\d+\.\d+-dev\.\d+$/
export function calendarVersion(iso) {
  const date = new Date(iso)
  if (!Number.isFinite(date.getTime())) throw new Error('Invalid release date')
  return `${date.getUTCFullYear()}.${date.getUTCMonth() + 1}.${date.getUTCDate()}`
}
export function devTag(iso, count) {
  if (!Number.isSafeInteger(count) || count < 1) throw new Error('Invalid main commit count')
  return `v${calendarVersion(iso)}-dev.${count}`
}
export function requiredPlatforms(tag) {
  if (devPattern.test(tag)) return ['macos-arm64']
  if (!calendarTag.test(tag)) throw new Error('Not a supported release tag')
  return PLATFORMS
}
export function installedAssets(tag, platform) {
  if (platform === 'macos-arm64')
    return [`Adea-${tag}-macos-arm64.dmg`, `Adea-${tag}-macos-arm64.app.tar.zst`]
  if (platform === 'windows-x64')
    return [`Adea-${tag}-windows-x64-Setup.zip`, `Adea-${tag}-windows-x64.tar.zst`]
  if (platform === 'linux-x64')
    return [`Adea-${tag}-linux-x64-Setup.tar.gz`, `Adea-${tag}-linux-x64.tar.zst`]
  throw new Error('Unsupported installer platform')
}
export function requiredAssets(tag) {
  return [
    ...installedAssets(tag, 'macos-arm64'),
    `Adea-${tag}-macos-arm64-update.tar.zst`,
    'latest.json',
    ...requiredPlatforms(tag)
      .filter((platform) => platform !== 'macos-arm64')
      .flatMap((platform) => installedAssets(tag, platform)),
  ]
}
function assert(condition, message) {
  if (!condition) throw new Error(message)
}
export function qualificationAssetName(identity) {
  assert(
    /^[1-9]\d*$/.test(String(identity.runId)) &&
      Number.isSafeInteger(identity.runAttempt) &&
      identity.runAttempt > 0,
    'Invalid qualification run/attempt identity'
  )
  return `qualification-${identity.runId}-${identity.runAttempt}.json`
}
function sameArtifact(saved, uploaded) {
  return (
    saved &&
    uploaded &&
    saved.name === uploaded.name &&
    saved.size > 0 &&
    saved.size === uploaded.size &&
    /^sha256:[a-f0-9]{64}$/.test(saved.digest) &&
    saved.digest === uploaded.digest
  )
}
export function validateQualification(release, receipt, sourceSha) {
  const platforms = requiredPlatforms(release.tag_name)
  assert(
    release.draft === false &&
      receipt.schema === 2 &&
      receipt.tag === release.tag_name &&
      receipt.sourceSha === sourceSha &&
      /^[a-f0-9]{40}$/.test(sourceSha) &&
      /^[a-f0-9]{40}$/.test(receipt.workflowSha),
    'Qualification identity mismatch'
  )
  qualificationAssetName(receipt)
  assert(
    receipt.platforms?.length === platforms.length &&
      receipt.installerReceipts?.length === platforms.length,
    'Missing native installer tests'
  )
  for (const platform of platforms) {
    assert(
      receipt.platforms.includes(platform) && receipt.installerTests?.includes(platform),
      `Missing native installer test: ${platform}`
    )
    const matches = receipt.installerReceipts.filter((item) => item.platform === platform)
    assert(matches.length === 1, `Missing or duplicate native installer receipt: ${platform}`)
    const native = matches[0]
    assert(
      native.schema === 2 &&
        native.installed === true &&
        native.launched === true &&
        native.rendererReady === true &&
        ['tag', 'sourceSha', 'workflowSha', 'runId', 'runAttempt'].every(
          (field) => native[field] === receipt[field]
        ),
      `Installer receipt identity mismatch: ${platform}`
    )
    assert(
      /^http:\/\/127\.0\.0\.1:[1-9]\d{3,4}$/.test(native.rendererEvidence?.origin ?? ''),
      `Missing native renderer origin: ${platform}`
    )
    validateRendererEvidence(native.rendererEvidence, native.rendererEvidence.origin)
    const names = installedAssets(release.tag_name, platform)
    assert(
      native.assets?.length === names.length &&
        names.every((name) => {
          const tested = native.assets.filter((asset) => asset.name === name)
          const uploaded = release.assets?.filter((asset) => asset.name === name) ?? []
          return (
            tested.length === 1 && uploaded.length === 1 && sameArtifact(tested[0], uploaded[0])
          )
        }),
      `Mismatched installed artifact: ${platform}`
    )
  }
  const required = requiredAssets(release.tag_name)
  assert(receipt.assets?.length === required.length, 'Incomplete qualification asset set')
  for (const name of required) {
    const uploaded = release.assets?.filter((asset) => asset.name === name) ?? []
    const saved = receipt.assets.filter((asset) => asset.name === name)
    assert(
      uploaded.length === 1 && uploaded[0].size > 0,
      `Missing, duplicate or empty asset: ${name}`
    )
    assert(
      saved.length === 1 && sameArtifact(saved[0], uploaded[0]),
      `Asset changed since qualification: ${name}`
    )
  }
  return true
}
export function buildQualification(release, identity, installerReceipts) {
  const platforms = requiredPlatforms(release.tag_name)
  const receipt = {
    schema: 2,
    ...identity,
    platforms,
    installerTests: platforms,
    installerReceipts,
    assets: requiredAssets(release.tag_name).map((name) => {
      const assets = release.assets?.filter((asset) => asset.name === name) ?? []
      assert(assets.length === 1, `Missing or duplicate asset: ${name}`)
      const { size, digest } = assets[0]
      return { name, size, digest }
    }),
  }
  validateQualification(release, receipt, identity.sourceSha)
  // Canonicalize only attested fields: retries cannot mutate a receipt through extra timestamps or logs.
  receipt.installerReceipts = platforms.map((platform) => {
    const native = installerReceipts.find((item) => item.platform === platform)
    return {
      schema: 2,
      ...identity,
      platform,
      installed: true,
      launched: true,
      rendererReady: true,
      rendererEvidence: native.rendererEvidence,
      assets: installedAssets(release.tag_name, platform).map((name) => {
        const { size, digest } = native.assets.find((asset) => asset.name === name)
        return { name, size, digest }
      }),
    }
  })
  return receipt
}
export function compareReleaseOrder(left, right) {
  const time = left.published_at.localeCompare(right.published_at)
  if (time) return time
  const first = BigInt(left.id),
    second = BigInt(right.id)
  return first < second ? -1 : first > second ? 1 : 0
}
export function promotionPlan(releases, now) {
  const published = releases.filter((r) => r.draft === false)
  const dailies = published
    .filter((r) => calendarTag.test(r.tag_name) && r.body?.includes('adea-channel:daily'))
    .toSorted(compareReleaseOrder)
  const stables = dailies.filter((r) => r.body.includes(`<!-- adea-stable:v1 ${r.tag_name} -->`))
  const stable = stables.at(-1)
  const batch = dailies.filter(
    (r) => r.prerelease === true && (!stable || compareReleaseOrder(r, stable) > 0)
  )
  const anchor =
    stable?.body.match(/<!-- adea-stable-time:(\S+) -->/)?.[1] ??
    stable?.published_at ??
    batch[0]?.published_at
  const elapsed = anchor && Date.parse(now) - Date.parse(anchor) >= 96 * 3600_000
  const candidate = elapsed ? (batch.at(-1) ?? stable) : stable
  if (!candidate) return null
  return {
    candidate,
    older: published.filter((r) => compareReleaseOrder(r, candidate) < 0),
    candidates: elapsed ? batch.toReversed() : [],
  }
}

export function validateQualificationRun(run, jobs, receipt, repository) {
  assert(
    String(run?.id) === String(receipt.runId) &&
      run?.conclusion === 'success' &&
      run.path === '.github/workflows/release-assets.yml' &&
      run.repository?.full_name === repository &&
      run.head_sha === receipt.workflowSha &&
      ['release', 'workflow_dispatch'].includes(run.event),
    'Qualification run identity or result mismatch'
  )
  assert(
    Number.isSafeInteger(receipt.runAttempt) &&
      receipt.runAttempt > 0 &&
      run.run_attempt === receipt.runAttempt,
    'Qualification attempt mismatch'
  )
  for (const platform of requiredPlatforms(receipt.tag)) {
    const matches = jobs.filter((job) => job.name === `Installer / ${platform}`)
    assert(
      matches.length === 1 && matches[0].conclusion === 'success',
      `Native installer job missing or unsuccessful: ${platform}`
    )
  }
  return true
}
