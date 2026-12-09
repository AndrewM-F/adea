// The Daily gate (adea#290): decides whether a tag's published release content is complete
// enough to advance the Daily channel pointers, and writes the release-page download list.
//
//   bun scripts/daily-gate.mjs <release-config.json> <tag> <release.json> <evidence-dir> <out-dir>
//
// The required matrix is the shared Framework profile named by release-config.json
// (dailyReleaseProfile, planned by @adea-ai/app-framework-release-tools): Apple silicon DMG,
// Windows x64 installer, Linux x64 portable, .deb and AppImage, plus the CLI for each platform.
// Every check in that plan must have all its files, and each platform's signed descriptors, in
// the tag's release.json, unless it is listed in PENDING below.
//
// PENDING is the explicit list of what this pipeline cannot produce or prove yet, with the
// reason. It lives in reviewed source, not in a CI variable, so nobody can widen it from a
// context. Each entry comes off in the change that lands its build and its native evidence.
// SIGNING_PENDING is the same for Developer ID + notarization and Authenticode.
//
// evidence-dir holds what the lane's jobs wrote: signing-<platform>.json from each daily job and
// qualified-<platform>.json from installer qualification. A required platform without its
// qualification receipt fails the gate, as does a platform whose signing is required but whose
// signing record says it was not signed. The checks in QUALIFIED_CHECKS (the Linux .deb,
// AppImage and CLI) also need their own receipt for the tag, written by
// desktop-qualify-linux-formats after it installs or unpacks the exact published package and
// launches the app from it (for the CLI: installs it with install.sh and starts adea serve).
//
// gate.json also reports every platform of the full release matrix separately as raw (which of
// its files the tag published) and trusted (whether its installer carries an OS code signature),
// plus whether the lane qualified it. While Apple and Windows signing is deferred an unsigned
// platform can still be published; it is never reported as trusted. NOT_BUILT names the
// platforms of the full matrix that no lane builds yet. Neither list changes the gate decision.
//
// Exit 0 with out-dir/gate.json and out-dir/downloads.md when the Daily may advance. Exit 1 with
// gate.json naming what is missing otherwise; the caller then leaves the previous Daily in place.
import { planDailyReleaseMatrix } from '@adea-ai/app-framework-release-tools'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Checks this pipeline does not build yet. Remove an entry only with its build and proof. */
export const PENDING = {
  'installer-windows-x64':
    'the Windows x64 installer has no Windows 10/11 install qualification in the release lane yet',
  'command-cli-windows-x64': 'ships with the Windows release job',
}

/**
 * Checks whose own installer qualification the gate requires, beyond their files: the evidence
 * file desktop-qualify-linux-formats writes after installing (or unpacking) and launching the
 * exact published package (scripts/desktop/desktop-qualify-linux-formats.sh).
 */
export const QUALIFIED_CHECKS = {
  'deb-linux-x64': 'qualified-linux-x64-deb.json',
  'appimage-linux-x64': 'qualified-linux-x64-appimage.json',
  'command-cli-linux-x64': 'qualified-linux-x64-cli.json',
}

/** Platforms whose installer signing is not required yet, with the missing credential. */
export const SIGNING_PENDING = {
  'macos-arm64':
    'a Developer ID Application certificate and App Store Connect notary key in adea-desktop-release',
  'windows-x64': 'an Authenticode code signing certificate and a Windows signing step',
}

/**
 * Platforms of the full release matrix (the Framework's desktop-v2 profile) that no lane of this
 * pipeline builds yet. Reported in gate.json and on the release page; not required by the gate.
 */
export const NOT_BUILT = {
  'macos-x64': 'no Intel macOS build lane yet',
  'linux-arm64': 'no Linux ARM64 build lane yet (portable, .deb and AppImage)',
}

/** Platforms whose installers carry an OS code signature (Linux packages do not). */
const SIGNED = ['macos-arm64', 'windows-x64']

/** Platforms the lane qualifies by installing the exact staged files. */
const QUALIFIED = ['linux-x64']

const LABELS = {
  dmg: (platform) => (platform === 'macos-arm64' ? 'macOS (Apple silicon)' : `macOS ${platform}`),
  'windows-setup': () => 'Windows x64 installer',
  'portable-linux': () => 'Linux x64 portable (.tar.gz)',
  deb: () => 'Linux x64 Debian and Ubuntu (.deb)',
  appimage: () => 'Linux x64 AppImage',
  command: (platform) => `Command line (${platform})`,
}

/**
 * Raw and trusted status of every platform, kept apart: raw says which of the platform's checks
 * have all their files in release.json, trusted says whether its installer was code signed.
 */
function platformStatus(plan, published, evidenceFiles, tag) {
  const rows = []
  for (const platform of new Set(plan.checks.map((check) => check.platform))) {
    const formats = plan.checks
      .filter((check) => check.platform === platform)
      .map((check) => ({
        check: check.name,
        raw: check.assets.every((name) => published.has(name))
          ? 'published'
          : Object.hasOwn(PENDING, check.name)
            ? 'pending'
            : 'missing',
      }))
    const publishedCount = formats.filter((f) => f.raw === 'published').length
    const raw =
      publishedCount === formats.length ? 'published' : publishedCount === 0 ? 'missing' : 'partial'
    const signing = evidenceFiles[`signing-${platform}.json`]
    const qualified = evidenceFiles[`qualified-${platform}.json`]
    rows.push({
      platform,
      raw,
      formats,
      trusted: !SIGNED.includes(platform)
        ? 'not-applicable'
        : signing?.signed === true && (signing.tag === undefined || signing.tag === tag)
          ? 'signed'
          : 'unsigned',
      ...(SIGNED.includes(platform) && Object.hasOwn(SIGNING_PENDING, platform)
        ? { trustPending: SIGNING_PENDING[platform] }
        : {}),
      qualified: QUALIFIED.includes(platform)
        ? qualified?.tag === tag && qualified?.passed === true
        : null,
    })
  }
  for (const [platform, reason] of Object.entries(NOT_BUILT))
    if (!rows.some((row) => row.platform === platform))
      rows.push({
        platform,
        raw: 'not-built',
        reason,
        formats: [],
        trusted: 'unsigned',
        qualified: null,
      })
  return rows
}

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))

/** The lane's evidence files (`*.json` in <dir>), by file name. */
function readEvidence(dir) {
  if (!existsSync(dir)) return {}
  return Object.fromEntries(
    readdirSync(dir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => [name, readJson(join(dir, name))])
  )
}

/**
 * The gate decision for one tag, from its release config, its published release.json and the
 * lane's evidence (file name to parsed JSON). Pure.
 */
export function dailyGate(config, tag, release, evidenceFiles) {
  if (release?.tag !== tag || !Array.isArray(release.assets))
    throw new Error(`release.json does not describe ${tag}`)
  const plan = planDailyReleaseMatrix(config, tag)
  const published = new Map(release.assets.map((asset) => [asset.name, asset]))
  const descriptors = (platform) => plan.assets.filter((name) => name.endsWith(`-${platform}.json`))
  const required = []
  const pending = []
  const missing = []
  for (const check of plan.checks) {
    if (Object.hasOwn(PENDING, check.name)) {
      pending.push({ check: check.name, reason: PENDING[check.name] })
      continue
    }
    required.push(check.name)
    const receipt = QUALIFIED_CHECKS[check.name]
    if (receipt) {
      const qualified = evidenceFiles[receipt]
      if (qualified?.tag !== tag || qualified?.passed !== true)
        missing.push({ check: `qualify-${check.name}`, file: receipt })
    }
    const files = [
      ...check.assets,
      ...(check.format === 'command' ? [] : descriptors(check.platform)),
    ]
    for (const name of files)
      if (!published.has(name)) missing.push({ check: check.name, file: name })
  }
  const platforms = [
    ...new Set(plan.checks.filter((c) => required.includes(c.name)).map((c) => c.platform)),
  ]
  const evidence = {}
  for (const platform of platforms) {
    const signing = evidenceFiles[`signing-${platform}.json`]
    const qualified = evidenceFiles[`qualified-${platform}.json`]
    evidence[platform] = { signing: signing ?? null, qualified: qualified ?? null }
    if (
      SIGNED.includes(platform) &&
      !Object.hasOwn(SIGNING_PENDING, platform) &&
      signing?.signed !== true
    )
      missing.push({ check: `signing-${platform}`, file: `signing-${platform}.json` })
    if (QUALIFIED.includes(platform) && (qualified?.tag !== tag || qualified?.passed !== true))
      missing.push({ check: `qualify-${platform}`, file: `qualified-${platform}.json` })
  }
  const downloads = plan.checks
    .filter((check) => check.format !== 'command')
    .map(
      (check) => published.get(check.assets[0]) && { check, asset: published.get(check.assets[0]) }
    )
    .filter(Boolean)
    .map(({ check, asset }) => ({
      platform: check.platform,
      label: LABELS[check.format](check.platform),
      name: asset.name,
      size: asset.size,
      sha256: asset.sha256,
    }))
  const signingPending = Object.entries(SIGNING_PENDING).map(([platform, reason]) => ({
    platform,
    reason,
  }))
  return {
    schema: 'adea/daily-gate/v1',
    tag,
    profile: plan.profile,
    advance: missing.length === 0,
    required,
    pending,
    signingPending,
    missing,
    evidence,
    platforms: platformStatus(plan, published, evidenceFiles, tag),
    downloads,
  }
}

const megabytes = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`

/** The release page's Downloads section, from a gate decision. */
export function downloadsMarkdown(gate, base) {
  const lines = ['## Downloads', '']
  for (const d of gate.downloads)
    lines.push(
      `- [${d.label}](${base}${gate.tag}/${d.name}) (${megabytes(d.size)}, SHA-256 \`${d.sha256}\`)`
    )
  // A pending check whose files the tag did publish is listed with the downloads (and, while its
  // signing is pending, under "Unsigned"), not as missing.
  const publishedChecks = new Set(
    (gate.platforms ?? []).flatMap((p) =>
      p.formats.filter((f) => f.raw === 'published').map((f) => f.check)
    )
  )
  const missingFormats = gate.pending.filter(
    (p) => !p.check.startsWith('command-') && !publishedChecks.has(p.check)
  )
  if (missingFormats.length) {
    lines.push('', 'Not in this release yet:', '')
    for (const p of missingFormats) lines.push(`- ${p.check}: ${p.reason}`)
  }
  const unsigned = gate.signingPending.filter((p) =>
    gate.downloads.some((d) => d.platform === p.platform)
  )
  if (unsigned.length) {
    lines.push('', 'Unsigned in this release:', '')
    for (const p of unsigned) lines.push(`- ${p.platform}: waiting on ${p.reason}`)
  }
  const notBuilt = (gate.platforms ?? []).filter((p) => p.raw === 'not-built')
  if (notBuilt.length) {
    lines.push('', 'Not built yet:', '')
    for (const p of notBuilt) lines.push(`- ${p.platform}: ${p.reason}`)
  }
  return lines.join('\n') + '\n'
}

if (import.meta.main) {
  const [configPath, tag, releasePath, evidenceDir, outDir, ...extra] = process.argv.slice(2)
  if (!configPath || !tag || !releasePath || !evidenceDir || !outDir || extra.length) {
    console.error(
      'usage: daily-gate.mjs <release-config.json> <tag> <release.json> <evidence-dir> <out-dir>'
    )
    process.exit(2)
  }
  const config = readJson(configPath)
  const gate = dailyGate(config, tag, readJson(releasePath), readEvidence(evidenceDir))
  mkdirSync(outDir, { recursive: true })
  writeFileSync(join(outDir, 'gate.json'), JSON.stringify(gate, null, 2) + '\n')
  const base = `${config.releaseFeed.base}${config.releaseFeed.app}/`
  writeFileSync(join(outDir, 'downloads.md'), downloadsMarkdown(gate, base))
  for (const p of gate.pending) console.log(`pending ${p.check}: ${p.reason}`)
  for (const p of gate.signingPending) console.log(`unsigned ${p.platform}: ${p.reason}`)
  for (const p of gate.platforms) {
    const qualified = p.qualified === null ? '' : ` qualified=${p.qualified}`
    console.log(`status ${p.platform}: raw=${p.raw} trusted=${p.trusted}${qualified}`)
  }
  if (!gate.advance) {
    for (const m of gate.missing) console.log(`missing ${m.check}: ${m.file}`)
    console.log(`refusing: ${tag} is not a complete Daily; the previous Daily stays in place`)
    process.exit(1)
  }
  console.log(`${tag} is a complete Daily for ${gate.required.join(', ')}`)
}
