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

// Timestamp strings repeat across re-read inventory snapshots, so keep the last few thousand
// parses; the node WeakMaps below make repeat reads of the same record a single lookup.
const parsedTimes = new Map<string, number>()
const PARSED_TIMES_MAX = 4_096

/** A timestamp in milliseconds, parsed once per distinct string until the bounded cache turns. */
export function parsedTimestamp(value: string | null | undefined): number {
  const key = value ?? ''
  const cached = parsedTimes.get(key)
  if (cached !== undefined) return cached
  const ms = Date.parse(key)
  if (parsedTimes.size >= PARSED_TIMES_MAX) {
    const oldest = parsedTimes.keys().next().value
    if (oldest !== undefined) parsedTimes.delete(oldest)
  }
  parsedTimes.set(key, ms)
  return ms
}

const lastSeenTimes = new WeakMap<
  object,
  Readonly<{ value: string | null | undefined; ms: number }>
>()
const lastProofTimes = new WeakMap<
  object,
  Readonly<{ value: string | null | undefined; ms: number }>
>()

/** The node's last-seen timestamp in milliseconds, parsed once per node and field value. */
export function nodeLastSeenTime(node: Pick<ApiRuntimeNode, 'lastSeenAt'>): number {
  const cached = lastSeenTimes.get(node)
  if (cached && cached.value === node.lastSeenAt) return cached.ms
  const ms = parsedTimestamp(node.lastSeenAt)
  lastSeenTimes.set(node, { value: node.lastSeenAt, ms })
  return ms
}

function nodeLastProofTime(node: Pick<ApiRuntimeNode, 'lastProofAt'>): number {
  const cached = lastProofTimes.get(node)
  if (cached && cached.value === node.lastProofAt) return cached.ms
  const ms = parsedTimestamp(node.lastProofAt)
  lastProofTimes.set(node, { value: node.lastProofAt, ms })
  return ms
}

const seenAt = (node: ApiRuntimeNode) =>
  Math.max(nodeLastSeenTime(node) || 0, nodeLastProofTime(node) || 0)

/** The node that names a machine: this computer's, else a live one seen last, else the last seen. */
function primaryOf(nodes: readonly ApiRuntimeNode[], isSelf: (node: ApiRuntimeNode) => boolean) {
  const self = nodes.find(isSelf)
  if (self) return self
  let live: ApiRuntimeNode | undefined
  let liveSeen = -Infinity
  let best: ApiRuntimeNode | undefined
  let bestSeen = -Infinity
  for (const node of nodes) {
    const seen = seenAt(node)
    if (seen > bestSeen) {
      best = node
      bestSeen = seen
    }
    if (node.pairingState !== 'revoked' && seen > liveSeen) {
      live = node
      liveSeen = seen
    }
  }
  return (live ?? best)!
}

/** The inventory's nodes as machines, first-listed first; a node without a machine is its own. */
export function runtimeNodeMachines(
  nodes: readonly ApiRuntimeNode[],
  isSelf: (node: ApiRuntimeNode) => boolean = () => false
): RuntimeNodeMachine[] {
  const groups = new Map<string, ApiRuntimeNode[]>()
  for (const node of nodes) {
    const key = node.machine?.key ?? node.id
    const members = groups.get(key)
    if (members) members.push(node)
    else groups.set(key, [node])
  }
  return [...groups].map(([key, members]) => ({
    key,
    nodes: members,
    primary: primaryOf(members, isSelf),
    guessed: members.some((node) => node.machine?.matchedBy === 'name'),
  }))
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let index = 0; index < a.length; index += 1)
      if (!sameValue(a[index], b[index])) return false
    return true
  }
  const prototype = Object.getPrototypeOf(a)
  if (
    (prototype !== Object.prototype && prototype !== null) ||
    Object.getPrototypeOf(b) !== prototype
  )
    return false
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  for (const key of keys) {
    if (!Object.hasOwn(b, key)) return false
    if (!sameValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]))
      return false
  }
  return true
}

function sameNodes(a: readonly ApiRuntimeNode[], b: readonly ApiRuntimeNode[]): boolean {
  if (a.length !== b.length) return false
  for (let index = 0; index < a.length; index += 1)
    if (a[index] !== b[index] && !sameValue(a[index], b[index])) return false
  return true
}

/**
 * Keeps unchanged machines as the same objects and the unchanged list as the same array, so a
 * refresh that touched one node leaves every other machine's row mounted.
 */
export function stabilizeRuntimeNodeMachines(
  previous: readonly RuntimeNodeMachine[] | undefined,
  next: readonly RuntimeNodeMachine[]
): readonly RuntimeNodeMachine[] {
  if (!previous || previous.length === 0) return next
  const byKey = new Map(previous.map((machine) => [machine.key, machine] as const))
  let sameList = previous.length === next.length
  const result = next.map((machine, index) => {
    const prior = byKey.get(machine.key)
    if (
      prior &&
      prior.guessed === machine.guessed &&
      (prior.primary === machine.primary || sameValue(prior.primary, machine.primary)) &&
      sameNodes(prior.nodes, machine.nodes)
    ) {
      if (sameList && prior !== previous[index]) sameList = false
      return prior
    }
    sameList = false
    return machine
  })
  return sameList ? previous : result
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
