import { readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'
import { inFlatpak } from '../../flatpak-host'
import type { DiscoveredLoopbackService } from '../browser/port-inventory'
import type { CappedCommandRunner } from './capped-command'

const LISTEN_STATE = '0A'
const IPV4_LOCAL_HEX = new Set(['0100007F', '00000000'])
const IPV6_LOCAL_HEX = new Set([
  '00000000000000000000000001000000',
  '00000000000000000000000000000000',
  '0000000000000000FFFF00000100007F',
])
/** The IPv6 binds that 127.0.0.1 reaches: a wildcard also takes IPv4, `::1` does not. */
const IPV6_DUAL_STACK_HEX = new Set(
  [...IPV6_LOCAL_HEX].filter((host) => host !== '00000000000000000000000001000000')
)
const SOCKET_INODE = /^socket:\[(\d+)\]$/

/**
 * Parses `/proc/net/tcp` or `/proc/net/tcp6` into an `inode -> ports` map for
 * listening loopback or wildcard sockets, matching `parseLsofOutput` local-host rules.
 */
export function parseProcNetTcp(
  raw: string,
  family: 'ipv4' | 'ipv6' | 'dual_stack'
): ReadonlyMap<string, readonly number[]> {
  const allowedHosts = {
    ipv4: IPV4_LOCAL_HEX,
    ipv6: IPV6_LOCAL_HEX,
    dual_stack: IPV6_DUAL_STACK_HEX,
  }[family]
  const byInode = new Map<string, number[]>()
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith('sl')) continue
    const fields = trimmed.split(/\s+/)
    // Format: sl local_address rem_address st tx_queue:rx_queue tr:tm->when retrnsmt uid timeout inode
    if (fields.length < 10) continue
    if (fields[3]?.toUpperCase() !== LISTEN_STATE) continue
    const localAddress = fields[1]
    const inode = fields[9]
    if (!localAddress || !inode || inode === '0' || !/^\d+$/.test(inode)) continue
    const colon = localAddress.indexOf(':')
    if (colon < 0) continue
    const hostHex = localAddress.slice(0, colon).toUpperCase()
    const portHex = localAddress.slice(colon + 1)
    if (!allowedHosts.has(hostHex) || !/^[0-9a-fA-F]{1,4}$/.test(portHex)) continue
    const port = Number.parseInt(portHex, 16)
    if (!Number.isSafeInteger(port) || port <= 0 || port >= 65_536) continue
    const existing = byInode.get(inode) ?? []
    if (!existing.includes(port)) existing.push(port)
    byInode.set(inode, existing)
  }
  return byInode
}

/** What the answers below read about processes. A process that is gone has nothing. */
type Processes = Readonly<{
  pids: readonly number[]
  name(pid: number): string | undefined
  /** What its open files point at, `socket:[<inode>]` among them. */
  files(pid: number): readonly string[]
  folder(pid: number): Buffer | undefined
}>

function attempt<T>(read: () => T): T | undefined {
  try {
    return read()
  } catch {
    return undefined
  }
}

function procProcesses(procRoot: string): Processes {
  const at = (pid: number, name: string) => join(procRoot, String(pid), name)
  return {
    pids: readdirSync(procRoot)
      .filter((entry) => /^\d+$/.test(entry))
      .map(Number)
      .filter((pid) => Number.isSafeInteger(pid) && pid > 0),
    name: (pid) => attempt(() => readFileSync(at(pid, 'comm'), 'utf8').trim()),
    files: (pid) =>
      (attempt(() => readdirSync(at(pid, 'fd'))) ?? []).flatMap(
        (fd) => attempt(() => readlinkSync(join(at(pid, 'fd'), fd))) ?? []
      ),
    folder: (pid) => attempt(() => readlinkSync(at(pid, 'cwd'), 'buffer')),
  }
}

/**
 * The same from outside this app's Flatpak, whose own /proc lists only Adea. Each line is a kind,
 * a process id and a value.
 */
const LIST_PROCESSES = `cd /proc && find . -mindepth 2 -maxdepth 2 -path './[0-9]*/cwd' -printf 'd%h %l\\n'
find . -mindepth 3 -maxdepth 3 -path './[0-9]*/fd/*' -lname 'socket:*' -printf 'f%h %l\\n'
for name in [0-9]*/comm; do read -r value <"$name" && printf 'n./%s %s\\n' "\${name%/comm}" "$value"; done
exit 0`

async function hostProcesses(run: CappedCommandRunner): Promise<Processes | undefined> {
  const listed = await run(['/bin/sh', '-c', `exec 2>/dev/null; ${LIST_PROCESSES}`])
  return listed.exitCode === 0 && !listed.truncated ? parseHostProcesses(listed.stdout) : undefined
}

export function parseHostProcesses(output: string): Processes {
  const names = new Map<number, string>()
  const folders = new Map<number, string>()
  const files = new Map<number, string[]>()
  for (const [, kind, id, value] of output.matchAll(/^([dfn])\.\/(\d+)(?:\/fd)? (.*)$/gm)) {
    const pid = Number(id)
    if (kind === 'n') names.set(pid, value!)
    else if (kind === 'd') folders.set(pid, value!)
    else files.set(pid, [...(files.get(pid) ?? []), value!])
  }
  return {
    pids: [...names.keys()],
    name: (pid) => names.get(pid),
    files: (pid) => files.get(pid) ?? [],
    folder: (pid) => {
      const folder = folders.get(pid)
      // Empty for a process of another user.
      return folder ? Buffer.from(folder) : undefined
    },
  }
}

/**
 * Reads listening loopback/wildcard TCP services from Linux `/proc` without requiring `lsof`.
 * Returns `undefined` if `/proc/net/tcp` cannot be read.
 */
function readLinuxProcListeningServices(
  processes: Processes,
  options: Readonly<{
    /** Only listeners that a connection to 127.0.0.1 reaches. */
    ipv4Reachable?: boolean
    /** Look only at these processes. */
    pids: readonly number[]
    procRoot: string
  }>
): readonly DiscoveredLoopbackService[] | undefined {
  const { procRoot } = options
  const byInode = new Map<string, number[]>()
  let tcpRaw: string
  try {
    tcpRaw = readFileSync(join(procRoot, 'net', 'tcp'), 'utf8')
  } catch {
    return undefined
  }
  for (const [inode, ports] of parseProcNetTcp(tcpRaw, 'ipv4')) {
    byInode.set(inode, [...ports])
  }
  try {
    const tcp6Raw = readFileSync(join(procRoot, 'net', 'tcp6'), 'utf8')
    for (const [inode, ports] of parseProcNetTcp(
      tcp6Raw,
      options.ipv4Reachable ? 'dual_stack' : 'ipv6'
    )) {
      const merged = byInode.get(inode) ?? []
      for (const port of ports) if (!merged.includes(port)) merged.push(port)
      byInode.set(inode, merged)
    }
  } catch {
    // IPv6 may be disabled on the kernel; IPv4 results remain valid.
  }
  if (byInode.size === 0) return []

  const seen = new Map<string, DiscoveredLoopbackService>()
  for (const pid of options.pids) {
    for (const target of processes.files(pid)) {
      const inode = SOCKET_INODE.exec(target)?.[1]
      for (const port of (inode && byInode.get(inode)) || []) {
        const key = `${port}:${pid}`
        if (!seen.has(key))
          seen.set(key, { host: 'localhost', port, processName: processes.name(pid) || null, pid })
      }
    }
  }
  return [...seen.values()].toSorted((left, right) => left.port - right.port)
}

/**
 * Answers for `lsof` where it cannot, in its own `-F` format: every process when it is not
 * installed, and otherwise the ones it leaves out. The lsof that Ubuntu 24.04 and Debian 12 ship
 * (4.95) skips a process whose kernel name holds an unpaired parenthesis, and the kernel cuts names
 * at 15 characters, so that is every Next.js server: `next-server (v1`.
 */
export function withLinuxProcAnswers(
  run: CappedCommandRunner,
  platform: NodeJS.Platform = process.platform,
  procRoot = '/proc'
): CappedCommandRunner {
  if (platform !== 'linux') return run
  return async (argv) => {
    const result = await run(argv)
    if (argv[0] !== 'lsof' || result.timedOut || result.truncated) return result
    // lsof exits 1 when it finds nothing; any other failure proves nothing.
    const nothing = result.exitCode === 1 && result.stdout.trim() === ''
    const answered = new Set(
      [...result.stdout.matchAll(/^p(\d+)$/gm)].map((match) => Number(match[1]))
    )
    const processes = inFlatpak()
      ? await hostProcesses(run)
      : attempt(() => procProcesses(procRoot))
    if (!processes) return result
    const pids = processes.pids.filter(
      (pid) =>
        result.spawnFailed ||
        // A name with a parenthesis is one lsof may have left out.
        (!answered.has(pid) && /[()]/.test(processes.name(pid) ?? ''))
    )
    const asked = argv.includes('-p') ? argv[argv.indexOf('-p') + 1] : undefined
    const lines = argv.includes('cwd')
      ? workingFolders(processes, asked?.split(',').map(Number) ?? [], new Set(pids))
      : argv.includes('-sTCP:LISTEN')
        ? listeners(processes, procRoot, pids)
        : undefined
    if (lines === undefined || (lines.length === 0 && !result.spawnFailed)) return result
    return {
      ...result,
      stdout: `${result.stdout}${lines.join('')}`,
      exitCode: nothing || result.spawnFailed ? 0 : result.exitCode,
      spawnFailed: false,
    }
  }
}

function listeners(
  processes: Processes,
  procRoot: string,
  pids: readonly number[]
): string[] | undefined {
  if (pids.length === 0) return []
  const options = { pids, procRoot }
  const all = readLinuxProcListeningServices(processes, options)
  const reachable = new Set(
    readLinuxProcListeningServices(processes, { ...options, ipv4Reachable: true })?.map(
      ({ pid, port }) => `${pid}:${port}`
    )
  )
  return all?.map(
    ({ pid, port, processName }) =>
      `p${pid}\nc${processName ?? ''}\nn${reachable.has(`${pid}:${port}`) ? '*' : '[::1]'}:${port}\n`
  )
}

/** Paths as lsof writes them in the C locale: a byte outside printable ASCII is `\xNN`. */
function workingFolders(
  processes: Processes,
  asked: readonly number[],
  unanswered: ReadonlySet<number>
): string[] {
  return asked.flatMap((pid) => {
    const path = unanswered.has(pid) ? processes.folder(pid) : undefined
    if (!path) return []
    const text = [...path]
      .map((byte) =>
        byte < 0x20 || byte > 0x7e || byte === 0x5c
          ? `\\x${byte.toString(16).padStart(2, '0')}`
          : String.fromCharCode(byte)
      )
      .join('')
    return [`p${pid}\nn${text}\n`]
  })
}
