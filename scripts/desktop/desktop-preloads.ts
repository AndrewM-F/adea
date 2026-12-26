// Names the workspace's own chunks in the desktop client's document, so the window fetches and
// compiles them while the shell is still starting (createBootClient in
// apps/desktop/shell/src/client-assets.ts sends the document before the boot has finished).
// The framework only names the entry's chunks: the workspace sits behind dynamic imports, which the
// window otherwise finds once the entry has run.
//
// Usage: bun scripts/desktop/desktop-preloads.ts <client directory>
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** One module of Vite's `.vite/manifest.json`, as far as this reads it. */
export interface ClientManifestEntry {
  readonly file: string
  readonly imports?: readonly string[]
}

/** What the desktop route starts at once (apps/web/src/start/routes/index.tsx), by manifest key. */
export const DESKTOP_START_MODULES = [
  'src/start/routes/index.tsx?tsr-split=component',
  'src/start/workspace-mount.tsx',
  'src/components/workspace-navigation-entry.tsx',
  'src/components/desktop-workspace-entry.tsx',
  '../../packages/apps/src/agent/conventional-workspace-entry.tsx',
  '../../packages/workspace-ui/src/home-view.tsx',
] as const

const MODULE_LINK = /<link\b[^>]*\brel="modulepreload"[^>]*>/g

/** Every chunk the start modules import statically, in the order the window needs them. */
export function desktopStartChunks(
  manifest: Readonly<Record<string, ClientManifestEntry>>
): string[] {
  const seen = new Set<string>()
  const files: string[] = []
  const visit = (key: string) => {
    if (seen.has(key)) return
    seen.add(key)
    const entry = manifest[key]
    if (!entry) throw new Error(`The client manifest has no ${key}`)
    for (const imported of entry.imports ?? []) visit(imported)
    if (entry.file.endsWith('.js') && !files.includes(entry.file)) files.push(entry.file)
  }
  for (const key of DESKTOP_START_MODULES) visit(key)
  return files
}

/**
 * Adds the missing preloads at the end of the head. They go last because Solid hydrates the head by
 * walking it from its first node (insertHeadScripts in client-assets.ts).
 */
export function addDesktopPreloads(html: string, files: readonly string[]): string {
  const named = (html.match(MODULE_LINK) ?? []).join('')
  const links = files
    .filter((file) => !named.includes(`"/${file}"`))
    .map((file) => `<link rel="modulepreload" href="/${file}">`)
    .join('')
  if (!html.includes('</head>')) throw new Error('The desktop document has no closing head tag')
  return html.replace('</head>', () => `${links}</head>`)
}

/** Adds the preloads to a built client's document, and returns how many chunks the window preloads. */
export function writeDesktopPreloads(client: string): number {
  // A standalone Vite build still has its map under the client directory.
  const viteMap = join(client, '.vite/manifest.json')
  const map = existsSync(viteMap) ? viteMap : join(client, '../.checks/vite-manifest.json')
  const manifest = JSON.parse(readFileSync(map, 'utf8')) as Record<string, ClientManifestEntry>
  const document = join(client, 'index.html')
  const files = desktopStartChunks(manifest)
  writeFileSync(document, addDesktopPreloads(readFileSync(document, 'utf8'), files))
  return files.length
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const client = process.argv[2]
  if (!client) throw new Error('Usage: bun scripts/desktop/desktop-preloads.ts <client directory>')
  console.log(`desktop client: the window preloads ${writeDesktopPreloads(client)} chunks`)
}
