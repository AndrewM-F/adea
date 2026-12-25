// The bridge ships with the app as one file and loads Roam's own SDK, which Node looks for beside
// it. So each release gets a folder with a copy of the bridge and a link to that release's packages.
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { writeFileDurably } from '../durable-file'
import { roamReleaseCommand, type StagedRoamRelease } from './roam-release'

/** Where the app has its bridge: beside the packaged main process, or in a checkout's build folder. */
export function shippedRoamBridge(mainDir: string): string {
  const packaged = join(mainDir, '..', 'roam-bridge', 'bridge.mjs')
  return existsSync(packaged)
    ? packaged
    : join(mainDir, '..', '..', 'build', 'roam-bridge', 'bridge.mjs')
}

/** The bridge's path, ready to run on this release's Node. Safe to repeat. */
export function placeRoamBridge(
  options: Readonly<{ source: string; dataDir: string; release: StagedRoamRelease }>
): string {
  const { release } = options
  const platform = process.platform as Parameters<typeof roamReleaseCommand>[0]
  const [, cli] = roamReleaseCommand(platform, release.releaseRoot, release.layout)
  // <packages>/@earendil-works/pi-roam/dist/pi-roam.js
  const packages = dirname(dirname(dirname(dirname(cli))))
  const bytes = readFileSync(options.source)
  const id = createHash('sha256').update(bytes).update(packages).digest('hex').slice(0, 24)
  const folder = join(options.dataDir, 'roam-bridge', id)
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const file = join(folder, 'bridge.mjs')
  // Written each time: what runs here gets the credential, so a changed copy is never trusted.
  writeFileDurably(file, bytes, { mode: 0o600, directoryMode: 0o700 })
  const link = join(folder, 'node_modules')
  if (lstatSync(link, { throwIfNoEntry: false })) rmSync(link)
  symlinkSync(packages, link, 'junction')
  return file
}
