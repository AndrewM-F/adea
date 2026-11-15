// The icon of an installed macOS app, as a small PNG data URL the renderer can draw next to the
// app's name (Settings › Default editor, Default terminal app). The bundle names its icon file in
// `Info.plist`; `plutil` reads that key and `sips` scales the `.icns` down, both through a fixed
// argv with no shell. A bundle without an `.icns` (or any failure) simply has no icon.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Drawn at 16 to 20px; 64 keeps it sharp on a 2x display and under ~10 KB. */
const ICON_PIXELS = 64
const TOOL_TIMEOUT_MS = 2_000

type Tools = Readonly<{
  platform?: string
  exists?: (path: string) => boolean
  run?: (file: string, args: readonly string[]) => string
  read?: (path: string) => Buffer
}>

const cache = new Map<string, string | undefined>()

/** The `.icns` a bundle declares, or undefined. */
export function bundleIconFile(bundle: string, tools: Tools = {}): string | undefined {
  const exists = tools.exists ?? existsSync
  const run =
    tools.run ??
    ((file, args) =>
      execFileSync(file, [...args], { encoding: 'utf8', timeout: TOOL_TIMEOUT_MS, stdio: 'pipe' }))
  let name: string
  try {
    name = run('/usr/bin/plutil', [
      '-extract',
      'CFBundleIconFile',
      'raw',
      '-o',
      '-',
      join(bundle, 'Contents', 'Info.plist'),
    ]).trim()
  } catch {
    return undefined
  }
  // A plain file name only: the key is the app's own data and must not walk out of its bundle.
  if (!/^[^/\\\0]{1,128}$/.test(name) || name === '.' || name === '..') return undefined
  const file = join(bundle, 'Contents', 'Resources', name.endsWith('.icns') ? name : `${name}.icns`)
  return exists(file) ? file : undefined
}

/** A PNG data URL of the bundle's icon; remembered per bundle for the life of the process. */
export function appBundleIcon(bundle: string, tools: Tools = {}): string | undefined {
  if ((tools.platform ?? process.platform) !== 'darwin') return undefined
  if (cache.has(bundle)) return cache.get(bundle)
  let icon: string | undefined
  let scratch: string | undefined
  try {
    const source = bundleIconFile(bundle, tools)
    if (source) {
      scratch = mkdtempSync(join(tmpdir(), 'adea-app-icon-'))
      const target = join(scratch, 'icon.png')
      const run =
        tools.run ??
        ((file, args) =>
          execFileSync(file, [...args], {
            encoding: 'utf8',
            timeout: TOOL_TIMEOUT_MS,
            stdio: 'pipe',
          }))
      run('/usr/bin/sips', [
        '-s',
        'format',
        'png',
        '-Z',
        String(ICON_PIXELS),
        source,
        '--out',
        target,
      ])
      icon = `data:image/png;base64,${(tools.read ?? readFileSync)(target).toString('base64')}`
    }
  } catch {
    icon = undefined
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true })
  }
  cache.set(bundle, icon)
  return icon
}

/** Test seam: forget every remembered icon. */
export function clearAppBundleIcons(): void {
  cache.clear()
}
