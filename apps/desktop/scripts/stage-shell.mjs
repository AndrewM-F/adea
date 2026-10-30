// Inputs the Electrobun `copy` stage (shell/electrobun.config.ts) packages
// beside the client, staged before every shell build.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const desktopRoot = dirname(dirname(fileURLToPath(import.meta.url)))
export const shellRoot = join(desktopRoot, 'shell')

export async function stageShellBuildInputs(env = process.env) {
  // The Dev Runtime terminal sidecar is a bundled component (M10 #185): bundle
  // its entry into the directory the copy stage carries into the app, so the
  // packaged component manifest resolves the real sidecar artifact
  // (shell/scripts/packaged-install.ts).
  const sidecar = spawnSync(
    'bun',
    [
      'build',
      'src/dev-runtime/terminal/sidecar/entry.ts',
      '--outdir',
      'build/sidecar-dist',
      '--target=bun',
      '--minify',
    ],
    { cwd: shellRoot, stdio: 'inherit', env }
  )
  if (sidecar.status !== 0) throw new Error('The terminal sidecar bundle failed')
  // The framework's post-exit update helper (run by shell/src/bun/index.ts).
  mkdirSync(join(shellRoot, 'build'), { recursive: true })
  copyFileSync(
    createRequire(join(desktopRoot, 'package.json')).resolve(
      '@adea-ai/app-framework/update-helper.js'
    ),
    join(shellRoot, 'build', 'update-helper.js')
  )
  await stagePiHostBundle()
}

const PI_HOST_RELEASES = 'https://github.com/adea-ai/control-plane/releases/download'
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')

/**
 * Stages the device Pi host the shell pins (shell/src/pi-device/pi-host-pin.json) into
 * build/pi-host: the release asset, kept only when its sha256 is the pinned one. Unpinned, the
 * directory is left empty and the app runs no Pi host. A cached file at the pin is reused.
 */
export async function stagePiHostBundle({
  pin = JSON.parse(readFileSync(join(shellRoot, 'src', 'pi-device', 'pi-host-pin.json'), 'utf8')),
  directory = join(shellRoot, 'build', 'pi-host'),
  fetchImpl = fetch,
} = {}) {
  const target = join(directory, 'pi-host.js')
  mkdirSync(directory, { recursive: true })
  if (!pin?.release || !pin.sha256) {
    rmSync(target, { force: true })
    return undefined
  }
  if (!/^workspace-v\d+\.\d+\.\d+$/.test(pin.release) || !/^[0-9a-f]{64}$/.test(pin.sha256))
    throw new Error('The pi-host pin is malformed')
  if (existsSync(target) && digest(readFileSync(target)) === pin.sha256) return target
  rmSync(target, { force: true })
  const response = await fetchImpl(`${PI_HOST_RELEASES}/${pin.release}/pi-host.js`)
  if (!response.ok) throw new Error(`The pi-host bundle download failed: ${response.status}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  if (digest(bytes) !== pin.sha256)
    throw new Error(`The pi-host bundle from ${pin.release} does not match its pinned sha256`)
  writeFileSync(target, bytes)
  return target
}
