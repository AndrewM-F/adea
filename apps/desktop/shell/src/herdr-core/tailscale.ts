// The person's tailnet, read but never changed.
//
// Machines on the same Tailscale network are reachable by name with no port
// forwarding, so the add flow suggests them beside the SSH config's hosts. Only
// `tailscale status --json` is read: it answers from the local daemon and
// connects nowhere. Adea still reaches the machine with the system ssh and the
// person still approves its host key, exactly as for any other host.
import { existsSync } from 'node:fs'

/** One machine on the tailnet that ssh could reach. */
export type TailnetPeer = Readonly<{
  /** The machine's own name on the tailnet, shown to the person. */
  label: string
  /** What ssh is given: the MagicDNS name, or the tailnet IPv4 address without MagicDNS. */
  host: string
}>

/** Systems that never run an SSH server a person would add. */
const NO_SSH_OS = new Set(['ios', 'android', 'tvos'])
/** A tailnet can be large; the add flow only needs the machines a person would pick. */
const MAX_PEERS = 32
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/
const NAME = /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/**
 * The online peers of a `tailscale status --json` answer, sorted by name. A daemon that is not
 * running, a peer that is offline or a phone, and anything that is not a plain name or address are
 * left out.
 */
export function parseTailnetPeers(output: string): TailnetPeer[] {
  let status: unknown
  try {
    status = JSON.parse(output)
  } catch {
    return []
  }
  if (!status || typeof status !== 'object') return []
  const { BackendState, Peer } = status as { BackendState?: unknown; Peer?: unknown }
  if (BackendState !== undefined && BackendState !== 'Running') return []
  if (!Peer || typeof Peer !== 'object') return []
  const peers: TailnetPeer[] = []
  const seen = new Set<string>()
  for (const raw of Object.values(Peer as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object') continue
    const peer = raw as Record<string, unknown>
    if (peer.Online !== true) continue
    const os = text(peer.OS)?.toLowerCase()
    if (os && NO_SSH_OS.has(os)) continue
    const dnsName = text(peer.DNSName)?.replace(/\.$/, '')
    const ipv4 = Array.isArray(peer.TailscaleIPs)
      ? peer.TailscaleIPs.find((ip): ip is string => typeof ip === 'string' && IPV4.test(ip))
      : undefined
    const host = dnsName && NAME.test(dnsName) ? dnsName : ipv4
    if (!host || seen.has(host)) continue
    const label = text(peer.HostName) ?? host.split('.')[0]!
    if (!NAME.test(label)) continue
    seen.add(host)
    peers.push({ label, host })
  }
  return peers
    .toSorted((a, b) => a.label.localeCompare(b.label) || a.host.localeCompare(b.host))
    .slice(0, MAX_PEERS)
}

/** Where the Tailscale command line lives: on PATH, or inside the macOS app. */
export function tailscaleCommand(
  which: (name: string) => string | null = (name) => Bun.which(name),
  exists: (path: string) => boolean = existsSync
): string | undefined {
  const onPath = which('tailscale')
  if (onPath) return onPath
  const app = '/Applications/Tailscale.app/Contents/MacOS/Tailscale'
  return exists(app) ? app : undefined
}
