import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Electrobun's stable build is an extractor; the smoke must run its installed payload. */
export async function resolveSmokeAppBundle(appBundle: string): Promise<{
  appBundle: string
  cleanup(): void
}> {
  if (existsSync(join(appBundle, 'Contents/MacOS/bun'))) return { appBundle, cleanup() {} }
  const resources = join(appBundle, 'Contents/Resources')
  const archives = existsSync(resources)
    ? readdirSync(resources).filter((name) => name.endsWith('.tar.zst'))
    : []
  if (archives.length !== 1) throw new Error('app bundle has no unique installed payload archive')
  const directory = mkdtempSync(join(tmpdir(), 'adea-supervision-payload-'))
  const cleanup = () => rmSync(directory, { recursive: true, force: true })
  try {
    const tar = Bun.spawnSync(
      ['tar', '--zstd', '-xf', join(resources, archives[0]!), '-C', directory],
      { stdout: 'ignore', stderr: 'pipe' }
    )
    if (tar.exitCode !== 0)
      throw new Error(`installed payload could not be extracted: ${tar.stderr.toString().trim()}`)
    const installed = join(directory, 'Adea.app')
    if (!existsSync(join(installed, 'Contents/MacOS/bun')))
      throw new Error('installed payload has no bundled Bun runtime')
    return { appBundle: installed, cleanup }
  } catch (error) {
    cleanup()
    throw error
  }
}
