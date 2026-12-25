import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let windowsConfig: string | undefined

/** An empty Bun config. Windows has no null device Bun can read, so it gets a private empty file. */
function emptyBunConfig(platform: NodeJS.Platform): string {
  if (platform !== 'win32') return '/dev/null'
  if (!windowsConfig || !existsSync(windowsConfig)) {
    windowsConfig = join(mkdtempSync(join(tmpdir(), 'adea-bun-')), 'bunfig.toml')
    writeFileSync(windowsConfig, '')
  }
  return windowsConfig
}

/**
 * Flags for running one of Adea's own scripts on Bun in a folder Adea does not control, such as a
 * project. Without them Bun reads that folder's bunfig.toml, which can preload code, and its .env.
 */
export function isolatedBunArgs(config: string = emptyBunConfig(process.platform)): string[] {
  return ['--no-env-file', `--config=${config}`]
}
