// Opt-in, read-only probe of an already unpacked, verified upstream CLI release.
// bun apps/desktop/scripts/probe-roam-release.ts <release-root> <manifest.json>
import { mkdtempSync, readFileSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { probeRoamRelease } from '../shell/src/pi-device/roam-release.ts'
import { captureOutput } from '../shell/src/supervision/capture.ts'
import { buildComponentEnv } from '../shell/src/supervision/process-adapter.ts'

const [releaseArg, manifestArg, ...extra] = process.argv.slice(2)
if (!releaseArg || !manifestArg || extra.length) {
  throw new Error('usage: probe-roam-release <verified release root> <manifest.json>')
}
const platform = process.platform
if (platform !== 'linux' && platform !== 'darwin' && platform !== 'win32') {
  throw new Error('unsupported Roam release platform')
}

const releaseRoot = resolve(releaseArg)
const manifest: unknown = JSON.parse(readFileSync(manifestArg, 'utf8'))
const packagePath = join(releaseRoot, 'node_modules', '@earendil-works', 'pi-roam', 'package.json')
const packageMetadata: unknown = JSON.parse(readFileSync(packagePath, 'utf8'))
const instanceRoot = mkdtempSync(join(tmpdir(), 'adea-roam-probe-'))
try {
  const env = buildComponentEnv(process.env, {
    HOME: instanceRoot,
    USERPROFILE: instanceRoot,
    TMPDIR: instanceRoot,
    TEMP: instanceRoot,
    TMP: instanceRoot,
    ...(platform === 'win32' && process.env.SystemRoot
      ? { SystemRoot: process.env.SystemRoot }
      : {}),
  })
  const receipt = await probeRoamRelease(
    { platform, releaseRoot, instanceRoot, manifest, packageMetadata },
    (argv) =>
      captureOutput(argv, { timeoutMs: 30_000, maxBytes: 64 * 1024, env, windowsHide: true })
  )
  console.log(JSON.stringify(receipt))
} finally {
  // A read-only probe must leave the directory empty. Never recursively remove it.
  rmdirSync(instanceRoot)
}
