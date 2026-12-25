// Installs the pinned Pi Roam release for this machine into a scratch data directory, through the
// same owner the app uses, and prints the release root and its manifest file for
// probe-roam-release.ts. It starts nothing.
// bun apps/desktop/scripts/stage-roam-runtime.ts <scratch data dir> [--reinstall]
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { createRoamRuntime } from '../shell/src/pi-device/roam-runtime-install.ts'

const [target, ...flags] = process.argv.slice(2)
if (!target || flags.some((flag) => flag !== '--reinstall') || flags.length > 1)
  throw new Error('usage: stage-roam-runtime <scratch data dir> [--reinstall]')
mkdirSync(resolve(target), { recursive: true, mode: 0o700 })
const dataDir = realpathSync(resolve(target))
const runtime = createRoamRuntime({ dataDir })
const started = performance.now()
const release = await runtime.ensure({ reinstall: flags.length === 1 })
const manifest = join(dataDir, 'manifest.json')
writeFileSync(manifest, JSON.stringify(release.manifest))
console.log(
  JSON.stringify({
    releaseRoot: release.releaseRoot,
    manifest,
    milliseconds: Math.round(performance.now() - started),
  })
)
