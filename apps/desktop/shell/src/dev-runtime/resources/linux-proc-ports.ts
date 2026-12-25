import { readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'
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

const processIds = (procRoot: string) =>
  readdirSync(procRoot)
    .filter((entry) => /^\d+$/.test(entry))
    .map(Number)
    .filter((pid) => Number.isSafeInteger(pid) && pid > 0)

/**
 * Reads listening loopback/wildcard TCP services from Linux `/proc` without requiring `lsof`.
 * Returns `undefined` if `/proc/net/tcp` cannot be read.
 */
function readLinuxProcListeningServices(
  options: Readonly<{
    /** Only listeners that a connection to 127.0.0.1 reaches. */
    ipv4Reachable?: boolean
    distinguishProcesses?: boolean
    /** Look only at these processes. */
    pids?: readonly number[]
    procRoot?: string
  }> = {}
): readonly DiscoveredLoopbackService[] | undefined {
  const procRoot = options.procRoot ?? '/proc'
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

  let pids: readonly number[]
  try {
    pids = options.pids ?? processIds(procRoot)
  } catch {
    return undefined
  }

  const seen = new Map<string, DiscoveredLoopbackService>()
  for (const pid of pids) {
    const entry = String(pid)
    const fdDir = join(procRoot, entry, 'fd')
    let fds: string[]
    try {
      fds = readdirSync(fdDir)
    } catch {
      continue
    }
    let processName: string | null | undefined
    for (const fd of fds) {
      let target: string
      try {
        target = readlinkSync(join(fdDir, fd))
      } catch {
        continue
      }
      const match = SOCKET_INODE.exec(target)
      if (!match) continue
      const ports = byInode.get(match[1]!)
      if (!ports) continue
      if (processName === undefined) {
        try {
          processName = readFileSync(join(procRoot, entry, 'comm'), 'utf8').trim() || null
        } catch {
          processName = null
        }
      }
      for (const port of ports) {
        const key = options.distinguishProcesses ? `${port}:${pid}` : String(port)
        if (seen.has(key)) continue
        seen.set(key, { host: 'localhost', port, processName, pid })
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
    let pids: number[]
    try {
      pids = processIds(procRoot).filter(
        (pid) => result.spawnFailed || (!answered.has(pid) && namedWithParenthesis(procRoot, pid))
      )
    } catch {
      return result
    }
    const asked = argv.includes('-p') ? argv[argv.indexOf('-p') + 1] : undefined
    const lines = argv.includes('cwd')
      ? workingFolders(procRoot, asked?.split(',').map(Number) ?? [], new Set(pids))
      : argv.includes('-sTCP:LISTEN')
        ? listeners(procRoot, pids)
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

function namedWithParenthesis(procRoot: string, pid: number): boolean {
  try {
    return /[()]/.test(readFileSync(join(procRoot, String(pid), 'comm'), 'utf8'))
  } catch {
    return false
  }
}

function listeners(procRoot: string, pids: readonly number[]): string[] | undefined {
  if (pids.length === 0) return []
  const options = { distinguishProcesses: true, pids, procRoot }
  const all = readLinuxProcListeningServices(options)
  const reachable = new Set(
    readLinuxProcListeningServices({ ...options, ipv4Reachable: true })?.map(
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
  procRoot: string,
  asked: readonly number[],
  unanswered: ReadonlySet<number>
): string[] {
  return asked.flatMap((pid) => {
    if (!unanswered.has(pid)) return []
    try {
      const path = readlinkSync(join(procRoot, String(pid), 'cwd'), 'buffer')
      const text = [...path]
        .map((byte) =>
          byte < 0x20 || byte > 0x7e || byte === 0x5c
            ? `\\x${byte.toString(16).padStart(2, '0')}`
            : String.fromCharCode(byte)
        )
        .join('')
      return [`p${pid}\nn${text}\n`]
    } catch {
      return []
    }
  })
}
