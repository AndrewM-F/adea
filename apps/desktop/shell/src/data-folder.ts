// Whether this computer lets ADEA keep its data, asked once before the boot opens any store.
//
// With a full disk, a folder it may not write, or a file where the folder belongs, the first store
// to open threw and the app was gone before its window loaded, with nothing said. The boot now
// waits here instead, and the window says what is wrong until it is put right.
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'

export type DataFolderProblem = Readonly<{
  kind: 'full' | 'not_writable' | 'not_a_folder'
  path: string
}>

/** What the first stores need to open: SQLite's shared-memory file alone takes 32 KiB. */
const PROBE_BYTES = 128 * 1024
/** The folders the boot writes to. One left behind by a run as another user stops it as well. */
const FOLDERS = ['', 'desktop-state', 'dev-runtime', 'local-agent']

/** Writes and removes a small file in each folder. It never changes a file that is there. */
export function dataFolderProblem(dataDir: string): DataFolderProblem | undefined {
  for (const name of FOLDERS) {
    const folder = name ? join(dataDir, name) : dataDir
    if (name && !existsSync(folder)) continue
    const probe = join(folder, `.adea-probe-${randomUUID()}`)
    let fd: number | undefined
    try {
      mkdirSync(folder, { recursive: true, mode: 0o700 })
      if (!statSync(folder).isDirectory()) return { kind: 'not_a_folder', path: folder }
      fd = openSync(probe, 'wx', 0o600)
      const wanted = name ? 1 : PROBE_BYTES
      if (writeSync(fd, Buffer.alloc(wanted)) < wanted) return { kind: 'full', path: folder }
      fsyncSync(fd)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOSPC' || code === 'EDQUOT') return { kind: 'full', path: folder }
      if (code === 'ENOTDIR' || code === 'EEXIST') return { kind: 'not_a_folder', path: folder }
      if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS')
        return { kind: 'not_writable', path: folder }
      // Anything else is left to the store that meets it.
    } finally {
      if (fd !== undefined) closeSync(fd)
      try {
        rmSync(probe, { force: true })
      } catch {
        // Never made.
      }
    }
  }
  return undefined
}

const COPY: Readonly<Record<DataFolderProblem['kind'], readonly [title: string, fix: string]>> = {
  full: ['Your disk is full', 'Free some space and ADEA opens by itself.'],
  not_writable: [
    'ADEA can’t write to its data folder',
    'Allow your account to write to it and ADEA opens by itself.',
  ],
  not_a_folder: [
    'A file is where ADEA keeps its data',
    'Move or rename it and ADEA opens by itself.',
  ],
}

const escapeHtml = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

/** The whole window while the folder has a problem. It loads again until the app answers. */
export function dataFolderPage({ kind, path }: DataFolderProblem): Response {
  const [title, fix] = COPY[kind]
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="refresh" content="3"><title>ADEA</title><style>:root{color-scheme:light dark}body{font:15px/1.5 system-ui,sans-serif;height:100vh;margin:0;display:grid;place-content:center;justify-items:center;text-align:center;padding:24px;box-sizing:border-box}h1{font-size:20px;margin:0 0 8px}p{margin:0 0 8px;max-width:60ch}code{font-size:13px;opacity:.7;overflow-wrap:anywhere}</style></head><body><main role="alert"><h1>${title}</h1><p>${fix}</p><code>${escapeHtml(path)}</code></main></body></html>`,
    { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } }
  )
}
