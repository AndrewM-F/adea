/**
 * Settings › Machines › Your machines lists one row per machine, with the ways into it under it:
 * the desktop app, `adea serve`, and SSH or direct connections that reach the same computer. The
 * server groups paired nodes by the host id they sent (or guesses, for older pairings, by owner, OS
 * and name, which the row labels). This is the pure part: grouping, which node speaks for the
 * machine, and which paths may be forgotten.
 */
import type { ApiRuntimeNode } from '@adea-ai/api-client'

/** A path not seen for this long is stale and may be forgotten. */
export const STALE_PATH_AFTER_MS = 7 * 24 * 60 * 60 * 1_000

/** One machine and its paired paths, in the order the inventory listed them. */
export type RuntimeNodeMachine = Readonly<{
  key: string
  nodes: readonly ApiRuntimeNode[]
  /** The path the machine's row speaks for: this computer's, else the freshest live one. */
  primary: ApiRuntimeNode
  /** Some path joined only by name, a guess for pairings made before host ids. */
  guessed: boolean
}>

const seenAt = (node: ApiRuntimeNode) =>
  Math.max(Date.parse(node.lastSeenAt ?? '') || 0, Date.parse(node.lastProofAt ?? '') || 0)

/** The node that names a machine: this computer's, else a live one seen last, else the last seen. */
function primaryOf(nodes: readonly ApiRuntimeNode[], isSelf: (node: ApiRuntimeNode) => boolean) {
  const self = nodes.find(isSelf)
  if (self) return self
  const live = nodes.filter((node) => node.pairingState !== 'revoked')
  const pool = live.length > 0 ? live : nodes
  return pool.reduce((best, node) => (seenAt(node) > seenAt(best) ? node : best))
}

/** The inventory's nodes as machines, first-listed first; a node without a machine is its own. */
export function runtimeNodeMachines(
  nodes: readonly ApiRuntimeNode[],
  isSelf: (node: ApiRuntimeNode) => boolean = () => false
): RuntimeNodeMachine[] {
  const groups = new Map<string, ApiRuntimeNode[]>()
  for (const node of nodes) {
    const key = node.machine?.key ?? node.id
    groups.set(key, [...(groups.get(key) ?? []), node])
  }
  return [...groups].map(([key, members]) => ({
    key,
    nodes: members,
    primary: primaryOf(members, isSelf),
    guessed: members.some((node) => node.machine?.matchedBy === 'name'),
  }))
}

/**
 * Whether a path may be forgotten: it is revoked, or it has not been seen for a week. A path that
 * is online now never is, and this computer's own path never is.
 */
export function forgettablePath(
  node: ApiRuntimeNode,
  input: Readonly<{ now: number; self: boolean; online: boolean }>
): boolean {
  if (input.self) return false
  if (node.pairingState === 'revoked') return true
  if (input.online) return false
  const seen = seenAt(node)
  return seen === 0 || input.now - seen >= STALE_PATH_AFTER_MS
}

/**
 * The directory rows (SSH, direct) that reach one of these nodes' machines, by the `device:<id>`
 * alias the directory gives a row it merged with an account machine. Those rows are drawn as paths
 * of that machine rather than as machines of their own.
 */
export function linkedDirectoryEntries<
  T extends Readonly<{ aliases: readonly string[]; routes: readonly { via: string }[] }>,
>(entries: readonly T[], nodeIds: readonly string[]): T[] {
  const ids = new Set(nodeIds.map((id) => `device:${encodeURIComponent(id)}`))
  return entries.filter(
    (entry) =>
      entry.routes.some((route) => route.via === 'ssh' || route.via === 'direct') &&
      entry.aliases.some((alias) => ids.has(alias))
  )
}
