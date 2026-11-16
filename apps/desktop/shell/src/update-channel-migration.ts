import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { writeFileAtomicSync } from './atomic-file'

/**
 * Adea publishes only daily and stable; there are no dev releases. An installation that chose the
 * retired dev channel still has `{"channel":"dev"}` in the framework's update channel store
 * (`<stateDirectory>/update-channel.json`). Before the updater reads it, that choice moves to
 * `pre-release`, the channel Adea labels Daily, so the installation keeps receiving updates and the
 * file stays valid once the framework no longer knows `dev`. Anything else is left untouched, and a
 * failure never stops the shell. Returns whether the file was rewritten.
 */
export function migrateRetiredUpdateChannel(stateDirectory: string): boolean {
  const path = join(stateDirectory, 'update-channel.json')
  try {
    const info = lstatSync(path)
    if (!info.isFile() || info.size > 4096) return false
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (
      typeof value !== 'object' ||
      value === null ||
      Object.keys(value).length !== 1 ||
      (value as { channel?: unknown }).channel !== 'dev'
    )
      return false
    writeFileAtomicSync(path, JSON.stringify({ channel: 'pre-release' }))
    return true
  } catch {
    return false
  }
}
