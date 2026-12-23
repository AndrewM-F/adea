// Opt-in, read-only probe of an already unpacked, verified upstream CLI release.
// bun apps/desktop/scripts/probe-roam-release.ts <release-root> <manifest.json>
import { mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync } from 'node:fs'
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
const scratchRoot = mkdtempSync(join(tmpdir(), 'adea-roam-probe-'))
try {
  // Node/Roam may prepare its home or temporary files even for a read-only query.
  // Keep those paths distinct so an empty Pi directory is an independent check.
  const instanceRoot = join(scratchRoot, 'pi')
  const home = join(scratchRoot, 'home')
  const temporary = join(scratchRoot, 'tmp')
  for (const directory of [instanceRoot, home, temporary]) mkdirSync(directory)
  const env = buildComponentEnv(process.env, {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    XDG_CACHE_HOME: join(home, '.cache'),
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    TMPDIR: temporary,
    TEMP: temporary,
    TMP: temporary,
    ...(platform === 'win32' && process.env.SystemRoot
      ? { SystemRoot: process.env.SystemRoot }
      : {}),
  })
  const receipt = await probeRoamRelease(
    { platform, releaseRoot, instanceRoot, manifest, packageMetadata },
    (argv) =>
      captureOutput(argv, { timeoutMs: 30_000, maxBytes: 64 * 1024, env, windowsHide: true })
  )
  // Require that the read-only probe left its Pi directory empty. Do this
  // before publishing a receipt, not in finally where it can mask failures.
  rmdirSync(instanceRoot)
  console.log(JSON.stringify(receipt))
} finally {
  // Only this process's freshly created disposable scratch root is removed.
  rmSync(scratchRoot, { recursive: true, force: true })
}
