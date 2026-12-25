// Leaves Home's looping backgrounds out of a desktop client that talks to a hosted cloud origin.
// They are about 18 MB, and most people keep a plain color. Each scene's still stays in the app;
// the shell downloads a loop from the cloud origin's own `/home/` files the first time it is shown
// (apps/desktop/shell/src/home-scenes.ts), checked against the size and SHA-256 listed here.
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { HOME_SCENES_FILE, type HomeSceneList } from '../../apps/desktop/shell/src/home-scenes.ts'

/** Removes the loops from `clientRoot` and lists them; returns the bytes the client lost. */
export function leaveOutHomeScenes(clientRoot: string): number {
  const directory = join(clientRoot, 'home')
  const scenes: Record<string, HomeSceneList[string]> = {}
  let removed = 0
  for (const name of readdirSync(directory).toSorted()) {
    if (!name.endsWith('.webp') || name.endsWith('-still.webp')) continue
    if (!existsSync(join(directory, name.replace(/\.webp$/, '-still.webp'))))
      throw new Error(`Home scene ${name} has no still beside it`)
    const file = readFileSync(join(directory, name))
    scenes[name] = {
      bytes: file.byteLength,
      sha256: createHash('sha256').update(file).digest('hex'),
    }
    removed += file.byteLength
  }
  writeFileSync(join(clientRoot, HOME_SCENES_FILE), `${JSON.stringify(scenes, null, 2)}\n`)
  for (const name of Object.keys(scenes)) rmSync(join(directory, name))
  return removed
}
