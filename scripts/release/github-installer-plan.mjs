// Adea only: plan a public installer mirror from a passed protected GitLab Daily.
const validTag = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/
const validSha = /^[a-f0-9]{40}$/
const digest = /^[a-f0-9]{64}$/
const limit = 2 * 1024 ** 3
export const repository = 'AndrewM-F/adea'
export const feed = 'https://adea.dev/releases/adea/'

const check = (value, reason) => {
  if (!value) throw new Error(reason)
}

export const releaseIdentity = (env) => {
  const tag = env.CI_COMMIT_TAG
  const source = env.CI_COMMIT_SHA
  check(
    env.CI === 'true' &&
      env.CI_PROJECT_ID === '88672280' &&
      env.CI_COMMIT_REF_PROTECTED === 'true' &&
      env.DESKTOP_RELEASE_DRY_RUN !== '1' &&
      validTag.test(tag ?? '') &&
      validSha.test(source ?? ''),
    'Requires the protected Adea release tag job'
  )
  return { tag, source }
}

function catalog(raw) {
  check(Array.isArray(raw) && raw.length > 0 && raw.length <= 1000, 'Invalid release asset list')
  const assets = new Map()
  for (const a of raw) {
    check(
      typeof a?.name === 'string' &&
        /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/.test(a.name) &&
        Number.isSafeInteger(a.size) &&
        a.size > 0 &&
        digest.test(a.sha256 ?? '') &&
        !assets.has(a.name),
      'Invalid or duplicate release asset'
    )
    assets.set(a.name, { name: a.name, size: a.size, sha256: a.sha256 })
  }
  return assets
}

function same(a, b) {
  return a && b && a.size === b.size && a.sha256 === b.sha256
}

export function installerPlan({ tag, source, gate, ledger, daily, release }) {
  check(validTag.test(tag ?? '') && validSha.test(source ?? ''), 'Invalid release identity')
  check(
    gate?.schema === 'adea/daily-gate/v1' &&
      gate.tag === tag &&
      gate.advance === true &&
      Array.isArray(gate.missing) &&
      gate.missing.length === 0,
    'The exact protected Daily did not pass its gate'
  )
  check(
    daily?.tag === tag &&
      release?.tag === tag &&
      daily.channel === 'daily' &&
      release.channel === 'daily',
    'The exact tag is not serving as Daily'
  )
  check(
    typeof daily.publishedAt === 'string' &&
      Number.isFinite(Date.parse(daily.publishedAt)) &&
      daily.publishedAt === release.publishedAt,
    'Daily publication time disagrees with its release'
  )
  const rows = Array.isArray(ledger?.releases) && ledger.releases.filter((x) => x?.tag === tag)
  check(
    ledger?.app === 'adea' &&
      rows?.length === 1 &&
      rows[0].kind === 'daily' &&
      rows[0].sourceSha === source &&
      rows[0].publishedAt === release.publishedAt,
    'Published release is not bound to this GitLab commit'
  )
  const left = catalog(release.assets)
  const right = catalog(daily.assets)
  check(
    left.size === right.size && [...left].every(([k, asset]) => same(asset, right.get(k))),
    'Daily and versioned release assets disagree'
  )
  const expected = new Set([
    `Adea-${tag}-macos-arm64.dmg`,
    `Adea-${tag}-windows-x64-Setup.exe`,
    `Adea-${tag}-linux-x64.AppImage`,
    `Adea-${tag}-linux-x64.deb`,
  ])
  const installers = []
  const selected = new Set()
  check(Array.isArray(gate.downloads), 'Daily has no qualified installer list')
  for (const a of gate.downloads) {
    if (!/\.(?:dmg|exe|deb|AppImage)$/.test(a?.name ?? '')) continue
    check(
      a.name.startsWith(`Adea-${tag}-`) &&
        !selected.has(a.name) &&
        same(a, left.get(a.name)) &&
        a.size < limit,
      'Installer differs from gate, repeats, or exceeds the GitHub limit'
    )
    selected.add(a.name)
    installers.push(left.get(a.name))
  }
  check(
    [...expected].every((name) => selected.has(name)),
    'A required public installer is missing'
  )
  return installers.toSorted((a, b) => a.name.localeCompare(b.name))
}

// Only emitted after installerPlan accepts the protected gate, exact published
// Daily manifests, and source-bound ledger. The site never selects GitHub latest.
export function installerReceipt({ tag, source, gate, ledger, daily, release, pipelineId }) {
  const assets = installerPlan({ tag, source, gate, ledger, daily, release })
  check(
    /^[1-9]\d*$/.test(pipelineId ?? '') && Number.isSafeInteger(Number(pipelineId)),
    'Missing protected GitLab pipeline identity'
  )
  return {
    schema: 'adea/github-installer-receipt/v1',
    app: 'adea',
    repository,
    tag,
    sourceSha: source,
    channel: 'daily',
    pipelineId: Number(pipelineId),
    publishedAt: new Date(daily.publishedAt).toISOString(),
    assets,
  }
}
