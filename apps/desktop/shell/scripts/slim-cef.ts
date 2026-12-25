// Makes the CEF that the Linux build bundles smaller without changing what runs:
// - libcef.so ships with its symbol tables, about 195 MB that only a native debugger reads. The
//   exported (dynamic) symbols the app links against stay.
// - Electrobun copies CEF's data files both beside the app's executables (`bin/`) and into
//   `bin/cef/`. Chromium looks beside the running executable, so the second copies are never opened.
// macOS and Windows render with the system webview and bundle no CEF, so there this finds nothing.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

/** CEF data files Chromium reads from the executable's own directory. */
const DATA_FILE =
  /^(?:resources\.pak|icudtl\.dat|chrome_(?:100|200)_percent\.pak|(?:v8_context_)?snapshot(?:_blob)?\.bin)$/

export interface SlimCefResult {
  /** Bytes of duplicate data files removed. */
  readonly duplicates: number
  /** Bytes of symbol tables removed from libcef.so. */
  readonly symbols: number
}

const isFile = async (path: string) =>
  lstat(path).then(
    (info) => info.isFile(),
    () => false
  )

async function digest(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

/** Removes `copy` when `original` is a regular file with the same bytes. Returns the bytes freed. */
async function removeDuplicate(original: string, copy: string): Promise<number> {
  if (!(await isFile(original)) || !(await isFile(copy))) return 0
  const { size } = await lstat(copy)
  if ((await lstat(original)).size !== size) return 0
  if ((await digest(original)) !== (await digest(copy))) return 0
  await rm(copy)
  return size
}

/** GNU strip, as the hosted Linux runners and developer machines carry it. */
function stripSymbols(library: string): void {
  const run = spawnSync('strip', ['--strip-unneeded', library], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (run.error && (run.error as NodeJS.ErrnoException).code === 'ENOENT') {
    process.stdout.write('strip is not installed; libcef.so keeps its symbol tables\n')
    return
  }
  if (run.error) throw run.error
  if (run.status !== 0)
    throw new Error(`Could not strip libcef.so: ${run.stderr.toString().trim()}`)
}

/** Slims the CEF of every app folder in a just-built Linux bundle. */
export async function slimLinuxCef(
  root: string,
  strip: (library: string) => void = stripSymbols
): Promise<SlimCefResult> {
  let duplicates = 0
  let symbols = 0
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const bin = join(root, entry.name, 'bin')
    const cef = join(bin, 'cef')
    const library = join(cef, 'libcef.so')
    if (!(await isFile(library))) continue
    for (const name of await readdir(cef))
      if (DATA_FILE.test(name))
        duplicates += await removeDuplicate(join(bin, name), join(cef, name))
    for (const name of await readdir(join(cef, 'locales')).catch(() => []))
      duplicates += await removeDuplicate(join(bin, 'locales', name), join(cef, 'locales', name))
    const before = (await lstat(library)).size
    strip(library)
    symbols += before - (await lstat(library)).size
  }
  return { duplicates, symbols }
}
