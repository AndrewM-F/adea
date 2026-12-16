import { readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'
import type { DiscoveredLoopbackService } from '../browser/port-inventory'

const LISTEN_STATE = '0A'
const IPV4_LOCAL_HEX = new Set(['0100007F', '00000000'])
const IPV6_LOCAL_HEX = new Set([
  '00000000000000000000000001000000',
  '00000000000000000000000000000000',
  '0000000000000000FFFF00000100007F',
])
const SOCKET_INODE = /^socket:\[(\d+)\]$/

/**
 * Parses `/proc/net/tcp` or `/proc/net/tcp6` into an `inode -> ports` map for
 * listening loopback or wildcard sockets, matching `parseLsofOutput` local-host rules.
 */
export function parseProcNetTcp(
  raw: string,
  family: 'ipv4' | 'ipv6'
): ReadonlyMap<string, readonly number[]> {
  const allowedHosts = family === 'ipv4' ? IPV4_LOCAL_HEX : IPV6_LOCAL_HEX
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

/**
 * Reads listening loopback/wildcard TCP services from Linux `/proc` without requiring `lsof`.
 * Returns `undefined` if `/proc/net/tcp` cannot be read.
 */
export function readLinuxProcListeningServices(
  options: Readonly<{
    ipv4Only?: boolean
    distinguishProcesses?: boolean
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
  if (!options.ipv4Only) {
    try {
      const tcp6Raw = readFileSync(join(procRoot, 'net', 'tcp6'), 'utf8')
      for (const [inode, ports] of parseProcNetTcp(tcp6Raw, 'ipv6')) {
        const merged = byInode.get(inode) ?? []
        for (const port of ports) if (!merged.includes(port)) merged.push(port)
        byInode.set(inode, merged)
      }
    } catch {
      // IPv6 may be disabled on the kernel; IPv4 results remain valid.
    }
  }
  if (byInode.size === 0) return []

  let procEntries: string[]
  try {
    procEntries = readdirSync(procRoot)
  } catch {
    return undefined
  }

  const seen = new Map<string, DiscoveredLoopbackService>()
  for (const entry of procEntries) {
    if (!/^\d+$/.test(entry)) continue
    const pid = Number(entry)
    if (!Number.isSafeInteger(pid) || pid <= 0) continue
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
