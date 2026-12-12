/*
 * One directory of the person's machines, whichever way each is reached (adea#331): this computer
 * first, then every machine reached over SSH, paired directly, on the person's account, or only
 * seen nearby. A machine reached two ways is one row with two routes.
 *
 * Identity: a row's id is the folder host id of its strongest route (`local`, `direct:`,
 * `device:`, `ssh:`), or `lan:<machine code>` for a machine only seen nearby, and every route's
 * own id is kept as an alias, so a page opened for `ssh:devbox` still finds the row once that
 * machine is also paired directly. Routes join on:
 *
 *   - the machine code (the fingerprint of the machine's key), which only the machine can prove:
 *     a direct pairing and a nearby advert with the same code are one machine;
 *   - the host name the machine reports about itself, but only when exactly one machine of each
 *     route has that name, so two `raspberrypi`s are never merged.
 *
 * A machine seen nearby is never trusted by being merged: it adds a route to show, not a grant.
 * Pure: no Solid, no DOM.
 */
import type {
  AdeaInstall,
  DirectMachine,
  Machine,
  MachineDirection,
  MachineKind,
  NearbyMachine,
  PeerMachine,
} from '@adea-ai/types/dev-runtime'

/** A machine-scoped Settings page a directory row links to. */
export type MachinePage = 'execution' | 'agents'

export type DirectoryRoute =
  | Readonly<{ via: 'local' }>
  | Readonly<{ via: 'ssh'; id: string; machine: Machine }>
  | Readonly<{ via: 'direct'; id: string; machine: DirectMachine }>
  | Readonly<{ via: 'account'; id: string; peer: PeerMachine }>
  | Readonly<{ via: 'nearby'; id: string; nearby: NearbyMachine }>

/**
 * Where a machine stands, best route first: `here` is this computer; `nearby` is only seen on the
 * network and not added; `pending` waits for that machine's person to allow this one.
 */
export type DirectoryStatus =
  | 'here'
  | 'online'
  | 'connecting'
  | 'unknown'
  | 'needs_login'
  | 'pending'
  | 'offline'
  | 'revoked'
  | 'nearby'

export type DirectoryEntry = Readonly<{
  id: string
  /** Every route's own id, the row's id first. */
  aliases: readonly string[]
  title: string
  kind: MachineKind
  os?: string
  status: DirectoryStatus
  routes: readonly DirectoryRoute[]
  direction?: MachineDirection
  machineCode?: string
  /** The install of Adea the machine runs and its version, when a route reported them. */
  install?: AdeaInstall
}>

export type DirectoryInput = Readonly<{
  /** This computer's name, OS, and the install of Adea it runs (this app and its version). */
  thisComputer?: Readonly<{ title?: string; os?: string; install?: AdeaInstall }>
  ssh?: readonly Machine[]
  direct?: readonly DirectMachine[]
  /**
   * `dev.peer.list`; only account machines are taken from it, direct ones come from `direct` (their
   * entry here only adds the install the machine reported).
   */
  peers?: readonly PeerMachine[]
  nearby?: readonly NearbyMachine[]
}>

const STATUS_RANK: Readonly<Record<DirectoryStatus, number>> = {
  here: 0,
  online: 1,
  connecting: 2,
  unknown: 3,
  needs_login: 4,
  pending: 5,
  offline: 6,
  revoked: 7,
  nearby: 8,
}

/** Which route names a merged row: the strongest proof of who the machine is. */
const ROUTE_RANK: Readonly<Record<DirectoryRoute['via'], number>> = {
  local: 0,
  direct: 1,
  account: 2,
  ssh: 3,
  nearby: 4,
}

const OS_LABEL: Readonly<Record<NonNullable<NearbyMachine['os']>, string>> = {
  macos: 'macOS',
  linux: 'Linux',
  windows: 'Windows',
}

/** A host name as a machine reports it, compared without case, domain or `.local`. */
export function hostKey(name: string | undefined): string | undefined {
  const trimmed = name?.trim().toLowerCase()
  if (!trimmed) return undefined
  const short = trimmed.replace(/\.local$/, '').split('.')[0]
  return short || undefined
}

function sshStatus(state: Machine['state']): DirectoryStatus {
  if (state === 'connected') return 'online'
  if (state === 'unreachable') return 'offline'
  return state
}

function directStatus(state: DirectMachine['state']): DirectoryStatus {
  if (state === 'reachable') return 'online'
  if (state === 'paired') return 'unknown'
  if (state === 'unreachable') return 'offline'
  return 'revoked'
}

function peerStatus(peer: PeerMachine): DirectoryStatus {
  if (peer.grant === 'revoked') return 'revoked'
  if (peer.grant === 'pending') return 'pending'
  return directStatus(peer.state)
}

type Node = {
  route: DirectoryRoute
  id: string
  title: string
  status: DirectoryStatus
  hosts: string[]
  code?: string
  kind?: MachineKind
  nickname?: string
  direction?: MachineDirection
  os?: string
  install?: AdeaInstall
}

function nodesOf(input: DirectoryInput): Node[] {
  const nodes: Node[] = []
  for (const machine of input.ssh ?? [])
    nodes.push({
      route: { via: 'ssh', id: `ssh:${machine.name}`, machine },
      id: `ssh:${machine.name}`,
      title: machine.nickname ?? machine.name,
      status: sshStatus(machine.state),
      hosts: [hostKey(machine.hostname)].filter((key): key is string => key !== undefined),
      ...(machine.kind ? { kind: machine.kind } : {}),
      ...(machine.nickname ? { nickname: machine.nickname } : {}),
      ...(machine.direction ? { direction: machine.direction } : {}),
    })
  const directInstall = new Map(
    (input.peers ?? []).flatMap((peer) =>
      peer.via === 'direct' && peer.install ? [[peer.machineId, peer.install] as const] : []
    )
  )
  for (const machine of input.direct ?? []) {
    const install = directInstall.get(machine.id)
    nodes.push({
      route: { via: 'direct', id: `direct:${machine.id}`, machine },
      id: `direct:${machine.id}`,
      title: machine.nickname ?? machine.name,
      status: directStatus(machine.state),
      hosts: [],
      code: machine.machineCode,
      ...(machine.kind ? { kind: machine.kind } : {}),
      ...(machine.nickname ? { nickname: machine.nickname } : {}),
      ...(machine.direction ? { direction: machine.direction } : {}),
      ...(install ? { install } : {}),
    })
  }
  for (const peer of input.peers ?? []) {
    if (peer.via !== 'account') continue
    const node = peer.machineId.startsWith('account:')
      ? peer.machineId.slice('account:'.length)
      : peer.machineId
    nodes.push({
      route: { via: 'account', id: `device:${node}`, peer },
      id: `device:${node}`,
      title: peer.nickname ?? peer.name,
      status: peerStatus(peer),
      hosts: [hostKey(peer.label)].filter((key): key is string => key !== undefined),
      ...(peer.kind ? { kind: peer.kind } : {}),
      ...(peer.nickname ? { nickname: peer.nickname } : {}),
      ...(peer.direction ? { direction: peer.direction } : {}),
      ...(peer.install ? { install: peer.install } : {}),
    })
  }
  for (const nearby of input.nearby ?? [])
    nodes.push({
      route: { via: 'nearby', id: nearby.id, nearby },
      id: nearby.id,
      title: nearby.label,
      status: 'nearby',
      hosts: [hostKey(nearby.label)].filter((key): key is string => key !== undefined),
      code: nearby.machineCode,
      ...(nearby.os ? { os: OS_LABEL[nearby.os] } : {}),
    })
  return nodes
}

/** Builds the directory: this computer first, then machines by status and name. */
export function buildMachineDirectory(input: DirectoryInput): DirectoryEntry[] {
  const nodes = nodesOf(input)
  const parent = nodes.map((_, index) => index)
  const find = (index: number): number => {
    while (parent[index] !== index) {
      parent[index] = parent[parent[index]!]!
      index = parent[index]!
    }
    return index
  }
  const union = (left: number, right: number) => {
    const a = find(left)
    const b = find(right)
    if (a !== b) parent[b] = a
  }

  // The machine code joins routes outright: only the machine holding the key shows it.
  const byCode = new Map<string, number>()
  nodes.forEach((node, index) => {
    if (!node.code) return
    const seen = byCode.get(node.code)
    if (seen === undefined) byCode.set(node.code, index)
    else union(seen, index)
  })

  // A host name joins routes only when it is unique within each route that reports it.
  const hostCounts = new Map<string, number>()
  for (const node of nodes)
    for (const host of node.hosts) {
      const key = `${node.route.via}\u0000${host}`
      hostCounts.set(key, (hostCounts.get(key) ?? 0) + 1)
    }
  const byHost = new Map<string, number>()
  nodes.forEach((node, index) => {
    for (const host of node.hosts) {
      if (hostCounts.get(`${node.route.via}\u0000${host}`) !== 1) continue
      const seen = byHost.get(host)
      if (seen === undefined) byHost.set(host, index)
      else if (nodes[seen]!.route.via !== node.route.via) union(seen, index)
    }
  })

  const groups = new Map<number, Node[]>()
  nodes.forEach((node, index) => {
    const root = find(index)
    groups.set(root, [...(groups.get(root) ?? []), node])
  })

  const entries: DirectoryEntry[] = []
  for (const group of groups.values()) {
    const ordered = group.toSorted(
      (left, right) => ROUTE_RANK[left.route.via] - ROUTE_RANK[right.route.via]
    )
    const lead = ordered[0]!
    const status = ordered
      .map((node) => node.status)
      .toSorted((left, right) => STATUS_RANK[left] - STATUS_RANK[right])[0]!
    // The person's own name wins over any route's name; then the strongest route's.
    const nickname = ordered.find((node) => node.nickname)?.nickname
    const kind = ordered.find((node) => node.kind)?.kind
    const direction = ordered.find((node) => node.direction)?.direction
    const os = ordered.find((node) => node.os)?.os
    const code = ordered.find((node) => node.code)?.code
    const install = ordered.find((node) => node.install)?.install
    entries.push({
      id: lead.id,
      aliases: ordered.map((node) => node.id),
      title: nickname ?? lead.title,
      kind: kind ?? 'server',
      ...(os ? { os } : {}),
      status,
      routes: ordered.map((node) => node.route),
      ...(direction ? { direction } : {}),
      ...(code ? { machineCode: code } : {}),
      ...(install ? { install } : {}),
    })
  }
  entries.sort(
    (left, right) =>
      STATUS_RANK[left.status] - STATUS_RANK[right.status] || left.title.localeCompare(right.title)
  )

  const local: DirectoryEntry = {
    id: 'local',
    aliases: ['local'],
    title: input.thisComputer?.title ?? 'This computer',
    kind: 'this-computer',
    ...(input.thisComputer?.os ? { os: input.thisComputer.os } : {}),
    status: 'here',
    routes: [{ via: 'local' }],
    ...(input.thisComputer?.install ? { install: input.thisComputer.install } : {}),
  }
  return [local, ...entries]
}

/** The row a machine id names, by its own id or any of its routes' ids. */
export function findMachineEntry(
  entries: readonly DirectoryEntry[],
  id: string
): DirectoryEntry | undefined {
  return (
    entries.find((entry) => entry.id === id) ?? entries.find((entry) => entry.aliases.includes(id))
  )
}

/** Whether a row is a machine the person added (not only seen nearby, and not revoked). */
export function isAddedMachine(entry: DirectoryEntry): boolean {
  return entry.routes.some((route) => route.via !== 'nearby') && entry.status !== 'revoked'
}

/** Whether its machine pages (Execution, Agents) can open: an added machine, or this computer. */
export function hasMachinePages(entry: DirectoryEntry): boolean {
  return isAddedMachine(entry) && entry.status !== 'pending'
}

/** The route Reconnect retries: SSH reconnects, a direct pairing is checked, an account machine re-read. */
export function reconnectRoute(entry: DirectoryEntry): DirectoryRoute | undefined {
  if (entry.status === 'here' || entry.status === 'online' || entry.status === 'revoked')
    return undefined
  return entry.routes.find(
    (route) => route.via === 'ssh' || route.via === 'direct' || route.via === 'account'
  )
}

const ROUTE_LABEL: Readonly<Record<DirectoryRoute['via'], string>> = {
  local: 'This computer',
  ssh: 'SSH',
  direct: 'Direct pair',
  account: 'Adea Connect',
  nearby: 'Nearby',
}

/** The muted line under a row's title: its OS, then each way it is reached. */
export function routeSummary(entry: DirectoryEntry): string {
  const ways = entry.routes
    .filter((route) => route.via !== 'local')
    .map((route) => ROUTE_LABEL[route.via])
  return [entry.os, ...new Set(ways)].filter(Boolean).join(' · ')
}

const CONNECTION_LABEL: Readonly<Partial<Record<DirectoryRoute['via'], string>>> = {
  ssh: 'SSH',
  direct: 'Direct pair',
  account: 'Adea Connect',
}

/** A chip for each way a machine is connected (SSH, Direct pair, Adea Connect), strongest first. */
export function connectionLabels(entry: DirectoryEntry): readonly string[] {
  const labels = entry.routes.flatMap((route) => CONNECTION_LABEL[route.via] ?? [])
  return [...new Set(labels)]
}

const INSTALL_LABEL: Readonly<Record<AdeaInstall['kind'], string>> = {
  desktop: 'Adea Desktop',
  server: 'Adea Server',
}

/** The install of Adea a machine runs, with its version: `Adea Server v0.158.0`. */
export function installLabel(install: AdeaInstall | undefined): string | undefined {
  if (!install) return undefined
  const version = install.version.startsWith('v') ? install.version : `v${install.version}`
  return `${INSTALL_LABEL[install.kind]} ${version}`
}
