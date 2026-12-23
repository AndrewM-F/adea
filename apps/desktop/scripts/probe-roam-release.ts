// Opt-in qualification of an already unpacked, verified upstream release.
// Without --lifecycle this is read-only; --lifecycle starts only a newly made disposable Pi.
// bun apps/desktop/scripts/probe-roam-release.ts <release-root> <manifest.json> [--lifecycle] [--mac-payload]
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { probeRoamRelease, roamReleaseCommand } from '../shell/src/pi-device/roam-release.ts'
import { captureOutput } from '../shell/src/supervision/capture.ts'
import { buildComponentEnv } from '../shell/src/supervision/process-adapter.ts'

const [releaseArg, manifestArg, ...extra] = process.argv.slice(2)
const lifecycle = extra.includes('--lifecycle')
const layout = extra.includes('--mac-payload') ? 'mac-payload' : 'cli'
if (
  !releaseArg ||
  !manifestArg ||
  new Set(extra).size !== extra.length ||
  extra.some((flag) => flag !== '--lifecycle' && flag !== '--mac-payload')
) {
  throw new Error(
    'usage: probe-roam-release <verified release root> <manifest.json> [--lifecycle] [--mac-payload]'
  )
}
const platform = process.platform
if (platform !== 'linux' && platform !== 'darwin' && platform !== 'win32') {
  throw new Error('unsupported Roam release platform')
}

if (layout === 'mac-payload' && (platform !== 'darwin' || process.arch !== 'arm64')) {
  throw new Error('unsupported Roam macOS app payload platform')
}

const releaseRoot = resolve(releaseArg)
const manifest: unknown = JSON.parse(readFileSync(manifestArg, 'utf8'))
const command = roamReleaseCommand(platform, releaseRoot, layout)
const packagePath = join(dirname(dirname(command[1])), 'package.json')
const payloadMetadata: unknown =
  layout === 'mac-payload'
    ? JSON.parse(readFileSync(join(releaseRoot, 'build.json'), 'utf8'))
    : undefined
const packageMetadata: unknown = JSON.parse(readFileSync(packagePath, 'utf8'))
const scratchRoot = realpathSync(mkdtempSync(join(tmpdir(), 'adea-roam-probe-')))
let cleanupConfirmed = true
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
  const run = (argv: readonly string[]) =>
    captureOutput(argv, {
      timeoutMs: lifecycle ? 180_000 : 30_000,
      maxBytes: 64 * 1024,
      env,
      windowsHide: true,
    })
  const receipt = await probeRoamRelease(
    { platform, releaseRoot, instanceRoot, manifest, packageMetadata, layout, payloadMetadata },
    run
  )
  // Require that the read-only probe left its Pi directory empty. Do this
  // before publishing a receipt, not in finally where it can mask failures.
  rmdirSync(instanceRoot)
  if (!lifecycle) {
    console.log(JSON.stringify(receipt))
  } else {
    mkdirSync(instanceRoot, { mode: 0o700 })
    const invoke = (...args: string[]) => run([...command, ...args, '--dir', instanceRoot])
    // Status text is used only for this release qualification (not product IPC).
    // Never emit start output: Roam may print a one-time owner sign-in link.
    const running = async () => {
      const result = await invoke('status')
      const pid = /^  pid\s+(\d+)$/m.exec(result.stdout)?.[1]
      const supervisor = /^  supervisor\s+(\d+)$/m.exec(result.stdout)?.[1]
      const directory = /^  data directory\s+(.+)$/m.exec(result.stdout)?.[1]?.trim()
      if (
        result.exitCode !== 0 ||
        !/^running\r?$/m.test(result.stdout) ||
        !pid ||
        !supervisor ||
        directory !== instanceRoot ||
        /^  failing\s+/m.test(result.stdout)
      ) {
        throw new Error('Disposable Roam instance was not healthy and supervised')
      }
      return { pid, supervisor }
    }
    const start = async () => {
      const result = await invoke('start', '--port', '0')
      if (result.exitCode !== 0) throw new Error('Disposable Roam start failed')
      return running()
    }
    const stop = async () => {
      const result = await invoke('stop', '--wait', '10')
      const status = await invoke('status')
      if (
        result.exitCode !== 0 ||
        status.exitCode !== 1 ||
        !/^not running\r?$/m.test(status.stdout)
      ) {
        throw new Error('Disposable Roam stop was not confirmed; scratch retained')
      }
      cleanupConfirmed = true
    }
    cleanupConfirmed = false
    try {
      const first = await start()
      const second = await start()
      if (first.pid !== second.pid || first.supervisor !== second.supervisor) {
        throw new Error('Roam duplicate start replaced its running instance')
      }
      const restart = await invoke('restart', '--port', '0')
      if (restart.exitCode !== 0) throw new Error('Disposable Roam restart failed')
      const restarted = await running()
      if (restarted.pid === first.pid && restarted.supervisor === first.supervisor) {
        throw new Error('Roam restart did not replace its instance')
      }
    } catch (error) {
      try {
        await stop()
      } catch (cleanupError) {
        const errors = [error, cleanupError]
        throw new AggregateError(errors, 'Roam trial and cleanup failed', { cause: cleanupError })
      }
      throw error
    }
    await stop()
    const lifecycleReceipt = { duplicateStart: true, restart: true, stopped: true }
    console.log(JSON.stringify({ ...receipt, lifecycle: lifecycleReceipt }))
  }
} finally {
  // Only this process's freshly created disposable scratch root is removed.
  if (cleanupConfirmed) rmSync(scratchRoot, { recursive: true, force: true })
}
