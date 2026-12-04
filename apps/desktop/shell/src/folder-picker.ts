// The native folder picker the add-project, worktree-root and device-sync surfaces ask for.
//
// Electrobun's `Utils.openFileDialog` runs the macOS open panel modally through a synchronous
// native call, so while the panel is up the bun event loop serves nothing: every page and the
// loopback API hang, and the app cannot even quit (#243). On macOS the panel therefore runs in its
// own `osascript` child instead. The shell keeps answering while it is open, a cancelled panel
// resolves to `[]`, and an abandoned one is closed after a bound and resolves to `[]` too. The
// starting folder travels as an argument, never inside the script text. Other platforms keep the
// Electrobun dialog.
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { win32 } from 'node:path'

export type FolderPickRequest = Readonly<{ startingFolder?: string }>

/** Runs one child and returns its exit code and stdout, or null when it could not run or timed out. */
export type FolderPickRunner = (
  executable: string,
  argv: readonly string[],
  timeoutMs: number
) => Promise<Readonly<{ code: number | null; stdout: string }> | null>

/** An open panel nobody answers is closed after this long. */
const FOLDER_PICK_TIMEOUT_MS = 10 * 60 * 1_000
const MAX_OUTPUT_BYTES = 64 * 1024

// `choose folder` raises -128 when the person cancels: that is an answer, `[]`. A starting folder
// that no longer exists raises another error; the panel then opens without one.
const PICK_SCRIPT = [
  'on run argv',
  'activate',
  'try',
  'set picked to choose folder with prompt "Choose a folder" default location (POSIX file (item 1 of argv))',
  'on error number errorNumber',
  'if errorNumber is -128 then return ""',
  'try',
  'set picked to choose folder with prompt "Choose a folder"',
  'on error',
  'return ""',
  'end try',
  'end try',
  'return POSIX path of picked',
  'end run',
] as const

const spawnRunner: FolderPickRunner = (executable, argv, timeoutMs) =>
  new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(executable, [...argv], { stdio: ['ignore', 'pipe', 'ignore'] })
    } catch {
      resolve(null)
      return
    }
    let settled = false
    let bytes = 0
    const out: Buffer[] = []
    const finish = (value: { code: number | null; stdout: string } | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => {
      finish(null)
      child.kill('SIGKILL')
    }, timeoutMs)
    child.stdout?.on('data', (chunk: Buffer) => {
      bytes += chunk.byteLength
      if (bytes > MAX_OUTPUT_BYTES) {
        finish(null)
        child.kill('SIGKILL')
        return
      }
      out.push(chunk)
    })
    child.on('error', () => finish(null))
    child.on('close', (code) => finish({ code, stdout: Buffer.concat(out).toString('utf8') }))
  })

/** The picked folder as an absolute path with no trailing slash, or nothing. */
export function pickedFolders(stdout: string): readonly string[] {
  const line = stdout.replace(/\r?\n$/, '')
  if (!line.startsWith('/') || line.includes('\n')) return []
  return [line.length > 1 ? line.replace(/\/+$/, '') : line]
}

function expandHome(folder: string, home: string): string {
  if (folder === '~') return home
  if (folder.startsWith('~/')) return `${home}${folder.slice(1)}`
  return folder
}

/**
 * Windows has no `~`: the native dialog is handed the home folder itself (`C:\Users\me`), and
 * `~/x` or `~\x` becomes a folder under it with Windows separators. Other starting folders pass
 * through unchanged.
 */
function windowsStartingFolder(folder: string, home: string): string {
  if (folder === '~') return home
  if (folder.startsWith('~/') || folder.startsWith('~\\')) return win32.join(home, folder.slice(2))
  return folder
}

/** The Electrobun dialog, with a Windows starting folder spelled the way Windows reads it. */
function nativeFor(
  options: Readonly<{
    platform: NodeJS.Platform
    native: (request: FolderPickRequest) => Promise<readonly string[]>
    home?: string
  }>
): (request: FolderPickRequest) => Promise<readonly string[]> {
  if (options.platform !== 'win32') return options.native
  return (request) =>
    options.native({
      ...request,
      startingFolder: windowsStartingFolder(
        request.startingFolder ?? '~',
        options.home ?? homedir()
      ),
    })
}

export function createFolderPicker(options: {
  platform: NodeJS.Platform
  /** The Electrobun dialog, for platforms whose panel does not block the event loop. */
  native: (request: FolderPickRequest) => Promise<readonly string[]>
  run?: FolderPickRunner
  home?: string
  timeoutMs?: number
}): (request: FolderPickRequest) => Promise<readonly string[]> {
  if (options.platform !== 'darwin') return nativeFor(options)
  const run = options.run ?? spawnRunner
  const timeoutMs = options.timeoutMs ?? FOLDER_PICK_TIMEOUT_MS
  // One panel at a time: a second ask while one is open waits for the same answer.
  let open: Promise<readonly string[]> | undefined
  return (request) => {
    if (open) return open
    const home = options.home ?? homedir()
    const start = expandHome(request.startingFolder ?? '~', home)
    const argv = PICK_SCRIPT.flatMap((line) => ['-e', line])
    open = run('/usr/bin/osascript', [...argv, start], timeoutMs)
      .then((result) => (result && result.code === 0 ? pickedFolders(result.stdout) : []))
      .catch(() => [] as readonly string[])
      .finally(() => {
        open = undefined
      })
    return open
  }
}

// The file picker the terminal's agent toolbar asks for: files only, several at once. On macOS it
// runs in its own `osascript` child for the same reason as the folder picker above.
const FILES_SCRIPT = [
  'on run argv',
  'activate',
  'try',
  'set picked to choose file with prompt "Choose files" default location (POSIX file (item 1 of argv)) with multiple selections allowed',
  'on error number errorNumber',
  'if errorNumber is -128 then return ""',
  'try',
  'set picked to choose file with prompt "Choose files" with multiple selections allowed',
  'on error',
  'return ""',
  'end try',
  'end try',
  'set out to ""',
  'repeat with f in picked',
  'set out to out & POSIX path of f & linefeed',
  'end repeat',
  'return out',
  'end run',
] as const

/** Each picked file as an absolute path, in the order the panel returned them. */
export function pickedFiles(stdout: string): readonly string[] {
  return stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith('/'))
    .slice(0, 64)
}

export function createFilePicker(options: {
  platform: NodeJS.Platform
  native: (request: FolderPickRequest) => Promise<readonly string[]>
  run?: FolderPickRunner
  home?: string
  timeoutMs?: number
}): (request: FolderPickRequest) => Promise<readonly string[]> {
  if (options.platform !== 'darwin') return nativeFor(options)
  const run = options.run ?? spawnRunner
  const timeoutMs = options.timeoutMs ?? FOLDER_PICK_TIMEOUT_MS
  let open: Promise<readonly string[]> | undefined
  return (request) => {
    if (open) return open
    const home = options.home ?? homedir()
    const start = expandHome(request.startingFolder ?? '~', home)
    const argv = FILES_SCRIPT.flatMap((line) => ['-e', line])
    open = run('/usr/bin/osascript', [...argv, start], timeoutMs)
      .then((result) => (result && result.code === 0 ? pickedFiles(result.stdout) : []))
      .catch(() => [] as readonly string[])
      .finally(() => {
        open = undefined
      })
    return open
  }
}
