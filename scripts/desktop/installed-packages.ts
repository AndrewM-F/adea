// Which packages a workspace has installed right now, for the live runner and its Vite dev server.
import { readdirSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'

function entries(directory: string): string[] {
  try {
    return readdirSync(directory).filter((name) => !name.startsWith('.'))
  } catch {
    return []
  }
}

/**
 * One line per package a workspace imports, with where its link points. bun links each to a folder
 * named after its version, so an install that changes one changes this text, a downgrade included.
 */
export function installedPackages(workspace: string): string {
  const root = join(workspace, 'node_modules')
  const names = entries(root).flatMap((name) =>
    name.startsWith('@') ? entries(join(root, name)).map((inner) => `${name}/${inner}`) : [name]
  )
  return names
    .toSorted()
    .map((name) => {
      try {
        return `${name} ${readlinkSync(join(root, name))}`
      } catch {
        // A real folder, not a link.
        return name
      }
    })
    .join('\n')
}

/**
 * Tells once when the installed packages differ from those at the call to this function. An install
 * still running is left alone: two reads in a row must agree.
 */
export function watchInstalledPackages(read: () => string): () => boolean {
  let known = read()
  let last = known
  return () => {
    const now = read()
    const settled = now === last
    last = now
    if (!settled || now === known) return false
    known = now
    return true
  }
}
