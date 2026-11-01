// Adea's contents gate for the app archive the release workflow stages
// (`release:inspect`, before installer qualification). The framework verifies
// the installer, its embedded archive and the installed version; this checks
// what only Adea knows the bundle must carry.
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { simPayloadOffenders } from '../../../scripts/check-desktop-sim-payload.mjs'
import { assertReleaseTarget } from './verify-release-target.mjs'

const PLATFORMS = ['macos-arm64', 'windows-x64', 'linux-x64']

// Git for Windows supplies GNU tar, which otherwise treats a D: path as a remote host.
const tarEnv =
  process.platform === 'win32' &&
  /GNU tar/i.test(spawnSync('tar', ['--version'], { encoding: 'utf8' }).stdout ?? '')
    ? { ...process.env, TAR_OPTIONS: '--force-local' }
    : process.env

function tar(args) {
  const result = spawnSync('tar', ['--zstd', ...args], {
    env: tarEnv,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 120_000,
  })
  if (result.error || result.status !== 0)
    throw new Error(`Could not read the app archive: ${result.error?.message ?? result.stderr}`)
  return result.stdout
}

/** Throws unless `archive` is a release-built Adea app with every bundled component. */
export function verifyReleasePayload(platform, archive) {
  if (!PLATFORMS.includes(platform)) throw new Error('Unsupported release platform')
  const mac = platform === 'macos-arm64'
  const resources = mac ? 'Adea.app/Contents/Resources' : 'Adea/Resources'
  const required = [
    // The single-UI client and the build target recorded beside it.
    `${resources}/app/client/index.html`,
    `${resources}/app/client/adea-desktop-target.json`,
    // The pinned Herdr Core, which runs every terminal, and its provenance
    // record: without them the app has no terminal backend.
    `${resources}/app/herdr-core/herdr-core${platform === 'windows-x64' ? '.exe' : ''}`,
    `${resources}/app/herdr-core/herdr-core.json`,
    // On Windows Core opens terminals through the console host that ships beside it.
    ...(platform === 'windows-x64'
      ? [
          `${resources}/app/herdr-core/conpty/conpty.dll`,
          `${resources}/app/herdr-core/conpty/x64/OpenConsole.exe`,
        ]
      : []),
    // The framework's post-exit update helper; in-app updates cannot apply without it.
    `${resources}/app/update-helper.js`,
    ...(mac
      ? [
          // The bundled CEF renderer, and the icon Hutch converts from
          // shell/icon.iconset while packing.
          'Adea.app/Contents/Frameworks/Chromium Embedded Framework.framework/Chromium Embedded Framework',
          `${resources}/AppIcon.icns`,
        ]
      : []),
  ]
  const paths = tar(['-tf', archive])
    .split(/\r?\n/)
    .filter(Boolean)
    .map((path) => path.replace(/^\.\//, ''))
  const listing = new Set(paths)
  const missing = required.filter((path) => !listing.has(path))
  // The managed agent installs from the bundled pinned archive; without it a
  // fresh install falls back to a network fetch and fails offline.
  const managedPi = `${resources}/app/managed-pi/managed-pi-`
  if (!paths.some((path) => path.startsWith(managedPi) && path.endsWith('.archive')))
    missing.push(`${managedPi}*.archive`)
  if (missing.length) throw new Error(`The app archive is missing ${missing.join(', ')}`)
  const offenders = simPayloadOffenders(paths)
  if (offenders.length) throw new Error(`Desktop contains Sim payload: ${offenders.join(', ')}`)
  // A locally built or hosted-dev client would talk to the wrong cloud.
  const target = assertReleaseTarget(
    tar(['-xOf', archive, `${resources}/app/client/adea-desktop-target.json`])
  )
  return { files: listing.size, cloudOrigin: target.cloudOrigin }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [platform, archive, ...extra] = process.argv.slice(2)
  if (!platform || !archive || extra.length)
    throw new Error('usage: verify-release-payload.mjs PLATFORM ARCHIVE')
  console.log(JSON.stringify(verifyReleasePayload(platform, archive)))
}
