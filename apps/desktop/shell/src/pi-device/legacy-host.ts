// Pi hosts left on a store by builds that never recorded their instance (adea #1961).
// Inspection is deliberately three-state: an incomplete process listing must not look like an
// empty store, because a host from an older build may still be attached to its shell.
import { inFlatpak, machinePid } from '../flatpak-host'
import { realpathSync, statSync } from 'node:fs'
import { readFile, readdir, readlink, stat } from 'node:fs/promises'
import { basename, join, win32 } from 'node:path'

import { parseProcNetTcp } from '../dev-runtime/resources/linux-proc-ports'

/** The SQLite file a Local Control Plane keeps under its data directory. */
export const PI_HOST_STORE_FILE = 'control-plane.sqlite'

export type LegacyPiHost = Readonly<{ pid: number; port: number; instanceId: string }>

export type LegacyPiHostHolder = Readonly<{
  pid: number
  relation: 'active' | 'orphan' | 'unknown'
  ports: readonly number[]
}>

export type LegacyStoreInspection =
  | Readonly<{ status: 'clear' }>
  | Readonly<{ status: 'holders'; holders: readonly LegacyPiHostHolder[] }>
  | Readonly<{
      status: 'unavailable'
      reason:
        | 'unsupported_platform'
        | 'store_inspection_failed'
        | 'lsof_unavailable'
        | 'lsof_failed'
        | 'proc_unavailable'
        | 'proc_failed'
        | 'restart_manager_unavailable'
        | 'restart_manager_failed'
    }>

type CommandResult = Readonly<{ code: number; stdout: string; stderr?: string }>

/** Runs read-only process inspection commands. A missing binary throws (or rejects). */
export type LegacyHostCommand = (argv: string[]) => CommandResult | Promise<CommandResult>

type StorePresence = 'present' | 'absent' | 'unavailable'
type LegacyStorePresence = (storePath: string) => StorePresence

/** A listing that has not answered in this long counts as failed, never as clear. */
const COMMAND_TIMEOUT_MS = 10_000

// lsof walks every process on the machine (a tenth of a second to over a second), so it runs off
// the shell's event loop; a launch waits for it, the window does not.
async function defaultCommand(argv: string[]): Promise<CommandResult> {
  const child = Bun.spawn(argv, {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: COMMAND_TIMEOUT_MS,
    ...(process.platform === 'win32' ? { windowsHide: true } : {}),
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  // A killed listing reports a signal and no exit code: never a clean "nothing holds it".
  return {
    code: child.signalCode ? 1 : code,
    stdout,
    stderr: child.signalCode ? 'timed out' : stderr,
  }
}

function defaultStorePresence(storePath: string): StorePresence {
  try {
    statSync(storePath)
    return 'present'
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent'
    return 'unavailable'
  }
}

/** `lsof -F p` output: each process starts with a pid and may include file descriptors. */
export function parseLsofPids(stdout: string): number[] | undefined {
  if (!stdout.endsWith('\n')) return undefined
  const records = stdout.slice(0, -1).split('\n')
  const pids = new Set<number>()
  let hasProcess = false
  for (const record of records) {
    if (hasProcess && /^f[^\s]+$/.test(record)) continue
    const match = /^p(\d+)$/.exec(record)
    if (!match) return undefined
    const pid = Number(match[1])
    if (!Number.isSafeInteger(pid) || pid < 1) return undefined
    pids.add(pid)
    hasProcess = true
  }
  return pids.size ? [...pids] : undefined
}

/** `lsof -F n` listener names: loopback IPv4/IPv6 ports only. */
export function parseLoopbackPorts(stdout: string): number[] {
  const ports = new Set<number>()
  for (const line of stdout.split('\n')) {
    const match = /^n(?:127\.0\.0\.1|\[::1\]|localhost):(\d+)$/.exec(line.trim())
    if (!match) continue
    const port = Number(match[1])
    if (port > 0 && port < 65536) ports.add(port)
  }
  return [...ports]
}

/** `ps -o ppid=,args=` for one pid: the parent pid and the full command line. */
export function parsePsLine(stdout: string): { ppid: number; args: string } | undefined {
  const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(stdout.split('\n')[0] ?? '')
  if (!match) return undefined
  return { ppid: Number(match[1]), args: match[2]! }
}

function unavailable(
  reason: Extract<LegacyStoreInspection, { status: 'unavailable' }>['reason']
): LegacyStoreInspection {
  return { status: 'unavailable', reason }
}

type InspectionInput = Readonly<{
  dataDir: string
  /** The pinned bundle's path; a host's command line must end with its file name. */
  bundlePath: string
  /** PIDs that are not signalable; if listed, they still block startup as unknown holders. */
  excludePids?: readonly number[]
  command?: LegacyHostCommand
  storePresence?: LegacyStorePresence
  platform?: NodeJS.Platform
  /** Windows only: %SystemRoot%, where the inbox PowerShell that lists the holders lives. */
  systemRoot?: string
  /** Linux only: where procfs is mounted, read when lsof is not installed. */
  procRoot?: string
}>

/**
 * Enumerates every process holding this store. Only a successfully empty listing is clear.
 * Unknown holders block launch; only an orphan with the pinned bundle command and verified
 * loopback /health identity is eligible for SIGTERM in the host supervisor.
 *
 * An answer that needs no process listing (no store yet, an unsupported platform) comes back
 * synchronously; one that lists processes is a promise, so the listing never blocks the shell.
 */
export function findLegacyPiHostCandidates(
  input: InspectionInput
): LegacyStoreInspection | Promise<LegacyStoreInspection> {
  const store = join(input.dataDir, PI_HOST_STORE_FILE)
  let presence: StorePresence
  try {
    presence = (input.storePresence ?? defaultStorePresence)(store)
  } catch {
    return unavailable('store_inspection_failed')
  }
  if (presence === 'unavailable') return unavailable('store_inspection_failed')
  // A file that does not exist cannot have an open handle at this snapshot. An older host can
  // still create/open it immediately after this check; startup documents and retains that race.
  if (presence === 'absent') return { status: 'clear' }

  const platform = input.platform ?? process.platform
  if (platform === 'win32') return listWindowsStoreHolders(input, store)
  if (platform !== 'darwin' && platform !== 'linux') return unavailable('unsupported_platform')
  if (!basename(input.bundlePath)) return unavailable('store_inspection_failed')
  return listStoreHolders(input, store)
}

/**
 * Windows has no lsof. The Restart Manager (rstrtmgr.dll, in every Windows since Vista) answers
 * the same question for one file: which processes have it open. It runs in the inbox Windows
 * PowerShell from System32 (never a PATH lookup), as a child process like lsof, so the listing
 * never blocks the shell and a fault in it cannot take the shell down.
 *
 * The whole script goes to PowerShell as -EncodedCommand (base64 of its UTF-16 text), and the
 * store path inside it as base64 too, so no character in a profile or workspace path, and no
 * command-line quoting rule, can change what runs.
 *
 * Output is lsof's `-F p` record format (`p<pid>` per line); an empty listing with exit 0 is the
 * only clear answer. Any diagnostic, other exit code or malformed output is unavailable, never
 * clear.
 */
export function windowsStoreHoldersScript(store: string): string {
  const encoded = Buffer.from(store, 'utf16le').toString('base64')
  return [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    `$store = [System.Text.Encoding]::Unicode.GetString([System.Convert]::FromBase64String('${encoded}'))`,
    `Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class AdeaPiHostStoreHolders {
  [StructLayout(LayoutKind.Sequential)]
  public struct RM_UNIQUE_PROCESS { public uint dwProcessId; public System.Runtime.InteropServices.ComTypes.FILETIME ProcessStartTime; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct RM_PROCESS_INFO {
    public RM_UNIQUE_PROCESS Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string strAppName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string strServiceShortName;
    public int ApplicationType;
    public uint AppStatus;
    public uint TSSessionId;
    [MarshalAs(UnmanagedType.Bool)] public bool bRestartable;
  }
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
  static extern int RmStartSession(out uint session, int flags, StringBuilder key);
  [DllImport("rstrtmgr.dll")]
  static extern int RmEndSession(uint session);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
  static extern int RmRegisterResources(uint session, uint files, string[] names, uint apps, RM_UNIQUE_PROCESS[] processes, uint services, string[] serviceNames);
  [DllImport("rstrtmgr.dll")]
  static extern int RmGetList(uint session, out uint needed, ref uint count, [In, Out] RM_PROCESS_INFO[] info, ref uint reasons);
  public static uint[] List(string path) {
    uint session;
    int rc = RmStartSession(out session, 0, new StringBuilder(64));
    if (rc != 0) throw new InvalidOperationException("RmStartSession " + rc);
    try {
      rc = RmRegisterResources(session, 1, new string[] { path }, 0, null, 0, null);
      if (rc != 0) throw new InvalidOperationException("RmRegisterResources " + rc);
      for (int attempt = 0; attempt < 5; attempt++) {
        uint needed = 0, count = 0, reasons = 0;
        rc = RmGetList(session, out needed, ref count, null, ref reasons);
        if (rc == 0) return new uint[0];
        if (rc != 234) throw new InvalidOperationException("RmGetList " + rc);
        RM_PROCESS_INFO[] info = new RM_PROCESS_INFO[needed];
        count = needed;
        rc = RmGetList(session, out needed, ref count, info, ref reasons);
        if (rc == 234) continue;
        if (rc != 0) throw new InvalidOperationException("RmGetList " + rc);
        List<uint> pids = new List<uint>();
        for (int i = 0; i < count; i++) pids.Add(info[i].Process.dwProcessId);
        return pids.ToArray();
      }
      throw new InvalidOperationException("RmGetList kept growing");
    } finally {
      RmEndSession(session);
    }
  }
}
'@`,
    "foreach ($id in [AdeaPiHostStoreHolders]::List($store)) { [Console]::Write('p' + $id + [char]10) }",
    'exit 0',
  ].join('\n')
}

/**
 * PowerShell's stderr without progress-only CLIXML: with stderr redirected, Windows PowerShell can
 * serialize progress records (such as its first-use module preparation) there, which says nothing
 * about the listing. An error record, or any other text, stays a diagnostic.
 */
export function windowsDiagnostics(stderr: string | undefined): string {
  const text = (stderr ?? '').trim()
  if (!text.startsWith('#< CLIXML')) return text
  const objects = text.slice('#< CLIXML'.length).trim()
  if (objects === '') return ''
  const progressOnly =
    /^<Objs\b[\s\S]*<\/Objs>$/.test(objects) &&
    // Every stream tag is progress: an error, warning or verbose record names its own stream.
    !/\bS="(?!progress")[^"]*"/.test(objects)
  return progressOnly ? '' : text
}

/** System32's Windows PowerShell; undefined unless SystemRoot is an absolute drive path. */
export function windowsPowerShell(systemRoot: string | undefined): string | undefined {
  if (!systemRoot || !/^[A-Za-z]:\\/.test(systemRoot) || /[\0\r\n]/.test(systemRoot))
    return undefined
  return win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

/**
 * Every process with the store open, from the Restart Manager. Each holder stays unknown and is
 * never signalled: Windows does not reparent an orphan to pid 1, so the POSIX orphan test has no
 * equivalent here. A held store waits for its holder (store_held), as an unknown holder does on
 * macOS and Linux; only an empty listing lets the host start.
 */
async function listWindowsStoreHolders(
  input: InspectionInput,
  store: string
): Promise<LegacyStoreInspection> {
  const powershell = windowsPowerShell(
    input.systemRoot ?? process.env.SystemRoot ?? process.env.SYSTEMROOT
  )
  if (!powershell) return unavailable('restart_manager_unavailable')
  const command = input.command ?? defaultCommand
  let result: CommandResult
  try {
    result = await command([
      powershell,
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
      Buffer.from(windowsStoreHoldersScript(store), 'utf16le').toString('base64'),
    ])
  } catch {
    return unavailable('restart_manager_unavailable')
  }
  if (result.code !== 0 || windowsDiagnostics(result.stderr))
    return unavailable('restart_manager_failed')
  if (result.stdout === '') return { status: 'clear' }
  const pids = parseLsofPids(result.stdout.replace(/\r\n/g, '\n'))
  if (!pids) return unavailable('restart_manager_failed')
  return {
    status: 'holders',
    holders: pids.map((pid) => ({ pid, relation: 'unknown' as const, ports: [] })),
  }
}

/**
 * lsof's stderr without its warnings: a `lsof: WARNING:` line and its "Output information may be
 * incomplete." follow-up (even with -w, some builds still print them) are about another file system, never about the file asked for. Anything else stays a
 * diagnostic that makes the listing unavailable.
 */
export function lsofDiagnostics(stderr: string | undefined): string {
  return (stderr ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(
      (line) =>
        line &&
        !line.startsWith('lsof: WARNING:') &&
        !/^Output information may be incomplete\.?$/.test(line)
    )
    .join('\n')
}

async function listStoreHolders(
  input: InspectionInput,
  store: string
): Promise<LegacyStoreInspection> {
  const command = input.command ?? defaultCommand
  const bundleName = basename(input.bundlePath)
  const excluded = new Set(input.excludePids ?? [])
  excluded.add(machinePid())

  let holders: number[]
  try {
    // -w: lsof's warnings about file systems it cannot stat (a macOS CoreDevice DeviceFS mount,
    // an unreachable network volume) say nothing about this store; they used to make every
    // listing "failed", so the host never started.
    const result = await command(['lsof', '-w', '-n', '-P', '-F', 'p', '--', store])
    const stderr = lsofDiagnostics(result.stderr)
    // lsof reports a genuinely empty file listing as exit 1 with no diagnostics. Any diagnostic,
    // other exit code, or malformed output makes the snapshot unavailable rather than clear.
    if (result.code === 1 && result.stdout === '' && !stderr) return { status: 'clear' }
    if (result.code !== 0 || stderr) return unavailable('lsof_failed')
    const pids = parseLsofPids(result.stdout)
    if (!pids || pids.length === 0) return unavailable('lsof_failed')
    holders = pids
  } catch {
    // Many Linux installs ship without lsof. procfs answers the same question on its own.
    if (inFlatpak()) return listHostStoreHolders(command, store)
    if ((input.platform ?? process.platform) === 'linux') return listProcStoreHolders(input, store)
    return unavailable('lsof_unavailable')
  }

  const found: LegacyPiHostHolder[] = []
  for (const pid of holders) {
    if (excluded.has(pid)) {
      found.push({ pid, relation: 'unknown', ports: [] })
      continue
    }
    let ps: CommandResult
    try {
      ps = await command(['ps', '-ww', '-o', 'ppid=,args=', '-p', String(pid)])
    } catch {
      found.push({ pid, relation: 'unknown', ports: [] })
      continue
    }
    const line = ps.code === 0 && !ps.stderr?.trim() ? parsePsLine(ps.stdout) : undefined
    if (!line) {
      found.push({ pid, relation: 'unknown', ports: [] })
      continue
    }

    // A holder with any other or unreadably different command stays unknown. This intentionally
    // prefers a temporary availability hold to treating a mixed-version host as an empty store.
    if (!line.args.endsWith(`/${bundleName}`)) {
      found.push({ pid, relation: 'unknown', ports: [] })
      continue
    }
    if (line.ppid !== 1) {
      found.push({ pid, relation: 'active', ports: [] })
      continue
    }

    try {
      const listen = await command([
        'lsof',
        '-w',
        '-n',
        '-P',
        '-a',
        '-p',
        String(pid),
        '-iTCP',
        '-sTCP:LISTEN',
        '-F',
        'n',
      ])
      if (lsofDiagnostics(listen.stderr)) {
        found.push({ pid, relation: 'unknown', ports: [] })
      } else if (listen.code === 0) {
        found.push({ pid, relation: 'orphan', ports: parseLoopbackPorts(listen.stdout) })
      } else if (listen.code === 1 && !listen.stdout.trim()) {
        // The process identity and orphan relationship are known, but with no listener it cannot
        // pass the independent /health check and therefore cannot be signalled.
        found.push({ pid, relation: 'orphan', ports: [] })
      } else {
        found.push({ pid, relation: 'unknown', ports: [] })
      }
    } catch {
      found.push({ pid, relation: 'unknown', ports: [] })
    }
  }
  return found.length > 0 ? { status: 'holders', holders: found } : { status: 'clear' }
}

/** A procfs read that failed because its process went away or belongs to another user. */
function skippableProcError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  // ENOENT/ESRCH: the process exited mid-scan. EACCES/EPERM: another user's process, which lsof
  // run as this user cannot list either; a Pi host this shell could signal is always our own.
  return code === 'ENOENT' || code === 'ESRCH' || code === 'EACCES' || code === 'EPERM'
}

/** `/proc/<pid>/stat`: the parent pid is the second field after the parenthesized command name. */
export function parseProcStatPpid(line: string): number | undefined {
  const close = line.lastIndexOf(')')
  if (close < 0) return undefined
  const fields = line
    .slice(close + 1)
    .trim()
    .split(/\s+/)
  const ppid = Number(fields[1])
  return Number.isSafeInteger(ppid) && ppid >= 0 ? ppid : undefined
}

/** `/proc/<pid>/cmdline`: NUL-separated arguments, joined with spaces as `ps -o args=` shows them. */
export function parseProcCmdline(raw: string): string | undefined {
  const args = raw.replace(/\0+$/, '').split('\0').join(' ').trim()
  return args || undefined
}

type ProcScan = Readonly<{ pid: number; holdsStore: boolean; sockets: readonly string[] }>

async function scanProcess(
  procRoot: string,
  pid: number,
  store: Readonly<{ dev: number; ino: number; name: string }>
): Promise<ProcScan | undefined> {
  const fdDir = join(procRoot, String(pid), 'fd')
  let fds: string[]
  try {
    fds = await readdir(fdDir)
  } catch (error) {
    if (skippableProcError(error)) return undefined
    throw error
  }
  let holdsStore = false
  const sockets: string[] = []
  for (const fd of fds) {
    let target: string
    try {
      target = await readlink(join(fdDir, fd))
    } catch (error) {
      if (skippableProcError(error)) continue
      throw error
    }
    const socket = /^socket:\[(\d+)\]$/.exec(target)
    if (socket) {
      sockets.push(socket[1]!)
      continue
    }
    // The link text is the path in the holder's own mount namespace; the device and inode decide.
    if (holdsStore || basename(target) !== store.name) continue
    try {
      const file = await stat(join(fdDir, fd))
      if (file.dev === store.dev && file.ino === store.ino) holdsStore = true
    } catch (error) {
      if (!skippableProcError(error)) throw error
    }
  }
  return { pid, holdsStore, sockets }
}

/**
 * The answer from inside Adea's Flatpak, whose /proc lists only Adea: which processes on the
 * computer have this store open. None is taken for an orphan that could be stopped.
 */
async function listHostStoreHolders(
  command: NonNullable<InspectionInput['command']>,
  store: string
): Promise<LegacyStoreInspection> {
  const pattern = realpathSync(store).replace(/[\\*?[\]]/g, '\\$&')
  let listed: string
  try {
    const script = `find /proc -mindepth 3 -maxdepth 3 -path '/proc/[0-9]*/fd/*' -lname "$1" 2>/dev/null; echo end`
    listed = (await command(['/bin/sh', '-c', script, 'sh', pattern])).stdout
  } catch {
    return unavailable('proc_unavailable')
  }
  if (!listed.endsWith('end\n')) return unavailable('proc_unavailable')
  const pids = new Set([...listed.matchAll(/^\/proc\/(\d+)\//gm)].map((match) => Number(match[1])))
  if (pids.size === 0) return { status: 'clear' }
  return {
    status: 'holders',
    holders: [...pids].map((pid) => ({ pid, relation: 'unknown' as const, ports: [] })),
  }
}

/**
 * The same three-state answer as the lsof listing, from Linux procfs alone: every process whose
 * open file descriptors include this store (matched by device and inode), each holder's parent and
 * command line, and its loopback TCP listeners. An unreadable /proc is unavailable, never clear.
 */
export async function listProcStoreHolders(
  input: Pick<InspectionInput, 'bundlePath' | 'excludePids' | 'procRoot'>,
  store: string
): Promise<LegacyStoreInspection> {
  const procRoot = input.procRoot ?? '/proc'
  const bundleName = basename(input.bundlePath)
  const excluded = new Set(input.excludePids ?? [])
  excluded.add(machinePid())

  let scans: ProcScan[]
  try {
    const storeStat = await stat(store)
    const target = { dev: storeStat.dev, ino: storeStat.ino, name: basename(store) }
    const entries = await readdir(procRoot)
    const pids = entries.filter((entry) => /^\d+$/.test(entry)).map(Number)
    // procfs always lists at least the reading process; an empty listing is not a real /proc.
    if (pids.length === 0) return unavailable('proc_unavailable')
    const scanned = await Promise.all(pids.map((pid) => scanProcess(procRoot, pid, target)))
    scans = scanned.filter((scan): scan is ProcScan => scan?.holdsStore === true)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    return unavailable(code === 'ENOENT' || code === 'EACCES' ? 'proc_unavailable' : 'proc_failed')
  }
  if (scans.length === 0) return { status: 'clear' }

  const found: LegacyPiHostHolder[] = []
  for (const scan of scans) {
    const { pid } = scan
    if (excluded.has(pid)) {
      found.push({ pid, relation: 'unknown', ports: [] })
      continue
    }
    let ppid: number | undefined
    let args: string | undefined
    try {
      ppid = parseProcStatPpid(await readFile(join(procRoot, String(pid), 'stat'), 'utf8'))
      args = parseProcCmdline(await readFile(join(procRoot, String(pid), 'cmdline'), 'utf8'))
    } catch {
      ppid = undefined
    }
    if (ppid === undefined || !args || !args.endsWith(`/${bundleName}`)) {
      found.push({ pid, relation: 'unknown', ports: [] })
      continue
    }
    if (ppid !== 1) {
      found.push({ pid, relation: 'active', ports: [] })
      continue
    }
    // Listeners in the holder's own network namespace, matched to its socket inodes.
    let ports: number[]
    try {
      const net = join(procRoot, String(pid), 'net')
      const listeners = new Map(parseProcNetTcp(await readFile(join(net, 'tcp'), 'utf8'), 'ipv4'))
      const tcp6 = await readFile(join(net, 'tcp6'), 'utf8').catch(() => '')
      for (const [inode, inodePorts] of parseProcNetTcp(tcp6, 'ipv6'))
        listeners.set(inode, [...(listeners.get(inode) ?? []), ...inodePorts])
      ports = [...new Set(scan.sockets.flatMap((inode) => listeners.get(inode) ?? []))]
    } catch {
      found.push({ pid, relation: 'unknown', ports: [] })
      continue
    }
    // With no listener the orphan cannot pass the /health check, so it is never signalled.
    found.push({ pid, relation: 'orphan', ports })
  }
  return { status: 'holders', holders: found }
}

/** Check 4: keeps only candidates whose loopback port answers /health as a Pi host. */
export async function confirmLegacyPiHosts(
  candidates: readonly LegacyPiHostHolder[],
  doFetch: typeof fetch,
  timeoutMs = 2_000
): Promise<LegacyPiHost[]> {
  const confirmed: LegacyPiHost[] = []
  for (const candidate of candidates) {
    if (candidate.relation !== 'orphan') continue
    for (const port of candidate.ports) {
      const instanceId = await healthInstanceId(doFetch, port, timeoutMs)
      if (instanceId) {
        confirmed.push({ pid: candidate.pid, port, instanceId })
        break
      }
    }
  }
  return confirmed
}

/** The instance id a Pi host's GET /health reports on this loopback port, if it is one. */
export async function healthInstanceId(
  doFetch: typeof fetch,
  port: number,
  timeoutMs: number
): Promise<string | undefined> {
  try {
    const response = await doFetch(`http://127.0.0.1:${port}/health`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (response.status !== 200) {
      await response.arrayBuffer().catch(() => undefined)
      return undefined
    }
    const body = (await response.json()) as { metadata?: { instanceId?: unknown } }
    const instanceId = body?.metadata?.instanceId
    return typeof instanceId === 'string' && instanceId.length > 0 && instanceId.length <= 128
      ? instanceId
      : undefined
  } catch {
    return undefined
  }
}
