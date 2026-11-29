// Drops the bundled CEF's UI translations other than English. Adea's UI is English only, and
// CEF ships one locale pack per language (and grammatical gender): about 50 MB of the macOS
// bundle. Chromium falls back to English when the system language has no pack, so only the
// browser's own strings (context menus, permission prompts) were ever translated.
// Only the Linux build bundles CEF now (src/desktop-renderer.ts); the macOS and Windows bundles
// render with the system webview and have no CEF packs, so there this finds nothing and frees 0.
import { lstat, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

/** English packs, kept: `en.lproj`, `en_GB.lproj` and their gender variants on macOS;
 *  `en-US.pak`, `en-GB.pak` and theirs in Linux and Windows `locales/`. */
const ENGLISH_LPROJ = /^en(?:_GB)?(?:_(?:FEMININE|MASCULINE|NEUTER))?\.lproj$/
const ENGLISH_PAK = /^en-(?:US|GB)(?:_(?:FEMININE|MASCULINE|NEUTER))?\.pak(?:\.info)?$/
const MAC_FRAMEWORK = 'Chromium Embedded Framework.framework'

/** Every non-English CEF locale pack under `root`, found without following links. */
export async function cefLocaleExtras(root: string): Promise<string[]> {
  const extras: string[] = []
  let seen = 0
  const pending = [{ path: root, depth: 0 }]
  while (pending.length) {
    const { path, depth } = pending.pop()!
    const entries = await readdir(path, { withFileTypes: true })
    if ((seen += entries.length) > 500_000 || depth > 24)
      throw new Error('Electrobun build is too large to scan')
    for (const entry of entries) {
      const child = join(path, entry.name)
      if (!entry.isDirectory()) continue
      // A folder is pruned only when it holds the English pack the browser falls back to.
      if (entry.name === MAC_FRAMEWORK) {
        const resources = join(child, 'Resources')
        const packs = await readdir(resources, { withFileTypes: true }).catch(() => [])
        if (packs.some((pack) => pack.isDirectory() && pack.name === 'en.lproj'))
          for (const pack of packs)
            if (
              pack.isDirectory() &&
              pack.name.endsWith('.lproj') &&
              !ENGLISH_LPROJ.test(pack.name)
            )
              extras.push(join(resources, pack.name))
      } else if (entry.name === 'locales') {
        const packs = await readdir(child, { withFileTypes: true })
        if (packs.some((pack) => pack.isFile() && pack.name === 'en-US.pak'))
          for (const pack of packs)
            if (
              pack.isFile() &&
              /\.pak(?:\.info)?$/.test(pack.name) &&
              !ENGLISH_PAK.test(pack.name)
            )
              extras.push(join(child, pack.name))
      }
      pending.push({ path: child, depth: depth + 1 })
    }
  }
  return extras
}

/** Removes the non-English CEF locale packs from a just-built bundle, refusing to follow a
 *  link. A locale folder without its English pack is left whole. Returns bytes freed. */
export async function pruneCefLocales(root: string): Promise<number> {
  const extras = await cefLocaleExtras(root)
  let freed = 0
  for (const path of extras) {
    const info = await lstat(path)
    if (info.isSymbolicLink()) throw new Error(`Unexpected link in the CEF locales: ${path}`)
    if (info.isDirectory())
      for (const file of await readdir(path)) freed += (await lstat(join(path, file))).size
    else freed += info.size
    await rm(path, { recursive: true })
  }
  return freed
}
