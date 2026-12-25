// What the system's own opener is asked to do with a worktree path when no app is named. `open` and
// `xdg-open` start a program as readily as they show a document, and a checkout's files carry no
// quarantine mark, so a path that would run is shown in the file manager instead.
import { lstatSync } from 'node:fs'
import { dirname, extname } from 'node:path'

/** File types, and macOS bundles, that run, install or redirect to something else when opened. */
const LAUNCHABLE = new Set([
  '.action',
  '.afploc',
  '.app',
  '.appimage',
  '.bat',
  '.cmd',
  '.com',
  '.command',
  '.deb',
  '.desktop',
  '.exe',
  '.fileloc',
  '.flatpakref',
  '.ftploc',
  '.inetloc',
  '.jar',
  '.jnlp',
  '.lnk',
  '.mobileconfig',
  '.mpkg',
  '.msi',
  '.pkg',
  '.prefpane',
  '.ps1',
  '.py',
  '.pyc',
  '.pyw',
  '.rpm',
  '.run',
  '.saver',
  '.terminal',
  '.tool',
  '.url',
  '.vncloc',
  '.webloc',
  '.workflow',
])

/** Document and media types a viewer shows whatever the file's mode is. */
const DOCUMENTS = new Set(
  (
    'md markdown txt text log csv tsv pdf rtf doc docx xls xlsx ppt pptx odt ods odp pages numbers key epub ' +
    'png jpg jpeg gif webp avif heic bmp ico tif tiff svg psd mp3 mp4 m4a mov wav webm'
  ).split(' ')
)

/** Source and settings types. macOS may know no app for one, and then goes by the mode instead. */
const SOURCES = new Set(
  (
    'mdx rst adoc tex json jsonc json5 yaml yml toml xml ini cfg conf env lock html htm css scss sass less ' +
    'js jsx mjs cjs ts tsx mts cts vue svelte astro c h cc cpp hpp cs go rs java kt kts swift m mm scala dart lua sql graphql proto zig ipynb diff patch'
  ).split(' ')
)

function launches(path: string, platform: NodeJS.Platform): boolean {
  const stats = lstatSync(path)
  const named = LAUNCHABLE.has(extname(path).toLowerCase())
  // Only macOS treats a folder as something to start.
  if (stats.isDirectory()) return platform === 'darwin' && named
  if (named || (stats.mode & 0o111) === 0) return named
  // Some mounts mark every file executable, so the mode says nothing about a known document.
  const type = extname(path).slice(1).toLowerCase()
  return !DOCUMENTS.has(type) && (platform === 'darwin' || !SOURCES.has(type))
}

/** The fixed argv that opens `path` with its default app, or shows it where opening would run it. */
export function defaultOpenArgv(
  path: string,
  platform: NodeJS.Platform = process.platform
): readonly string[] {
  const reveal = launches(path, platform)
  if (platform === 'darwin') return reveal ? ['open', '-R', path] : ['open', path]
  return ['xdg-open', reveal ? dirname(path) : path]
}
