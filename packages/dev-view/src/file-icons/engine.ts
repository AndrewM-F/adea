// The heavy half of file icons: the whole Catppuccin icon set (about 300 kB) and
// the lookup rules. Load it only through `file-icon.tsx`, which imports it on
// first use so views that never list a file do not pay for it.
//
// Adapted from Terax's explorer icon engine (Apache-2.0); icons from the
// Catppuccin VS Code icon theme via @iconify-json/catppuccin (MIT). See NOTICE.
import catppuccin from '@iconify-json/catppuccin/icons.json'

import { fileExtensions, fileNames, folderNames } from './maps'

export type IconifySet = Readonly<{
  icons: Readonly<Record<string, { body: string }>>
  aliases?: Readonly<Record<string, { parent: string }>>
  width?: number
  height?: number
}>

export type IconMaps = Readonly<{
  fileNames: Readonly<Record<string, string>>
  fileExtensions: Readonly<Record<string, string>>
  folderNames: Readonly<Record<string, string>>
}>

export type IconEngine = Readonly<{
  /** A data URL for a file's icon, from its name (a path's last segment). */
  fileIconUrl(name: string): string
  /** A data URL for a folder's icon; `open` when it is expanded. */
  folderIconUrl(name: string, open: boolean): string
}>

/** Everything after the first dot, so `a.test.ts` tries `test.ts`, then `ts`. */
function extensionOf(name: string): string {
  const dot = name.indexOf('.', 1)
  return dot === -1 || dot === name.length - 1 ? '' : name.slice(dot + 1)
}

/** Pure, so the lookup order is testable against a tiny set. */
export function createIconEngine(set: IconifySet, maps: IconMaps): IconEngine {
  const box = `0 0 ${set.width ?? 16} ${set.height ?? 16}`
  const urls = new Map<string, string | null>()

  const url = (icon: string): string | null => {
    const cached = urls.get(icon)
    if (cached !== undefined) return cached
    const body = set.icons[icon]?.body ?? set.icons[set.aliases?.[icon]?.parent ?? '']?.body
    const made = body
      ? `data:image/svg+xml;utf8,${encodeURIComponent(
          `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box}">${body}</svg>`
        )}`
      : null
    urls.set(icon, made)
    return made
  }

  return {
    fileIconUrl(name) {
      const lower = name.toLowerCase()
      const named = maps.fileNames[lower]
      if (named) {
        const found = url(named)
        if (found) return found
      }
      for (let ext = extensionOf(lower); ext; ext = extensionOf(ext)) {
        const found = url(maps.fileExtensions[ext] ?? ext)
        if (found) return found
      }
      return url('file') ?? ''
    },
    folderIconUrl(name, open) {
      const lower = name.toLowerCase()
      const icon = maps.folderNames[lower] ?? `folder-${lower}`
      const own = (open ? url(`${icon}-open`) : null) ?? url(icon)
      return own ?? url(open ? 'folder-open' : 'folder') ?? ''
    },
  }
}

export const iconEngine: IconEngine = createIconEngine(catppuccin as IconifySet, {
  fileNames,
  fileExtensions,
  folderNames,
})
