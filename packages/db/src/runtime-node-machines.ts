// Pure machine grouping, independent of database reads and runtime-node mutations.

export type RuntimeNodeMachineMatch = 'host' | 'name' | 'single'

/** The machine a node belongs to: every node with the same key is one machine. */
export type RuntimeNodeMachine = Readonly<{ key: string; matchedBy: RuntimeNodeMachineMatch }>

type RuntimeNodeMachineCandidate = Readonly<{
  id: string
  hostId: string | null
  ownerUserId: string
  displayName: string
  platform: string
  forgottenAt: Date | null
}>

/** Owner, OS family and name: what two pairings of one machine share when neither sent a host id. */
function runtimeNodeNameKey(node: RuntimeNodeMachineCandidate): string {
  const os = node.platform.split('-')[0] ?? node.platform
  return `${node.ownerUserId}\0${os}\0${node.displayName.trim().toLowerCase()}`
}

/**
 * Groups a workspace's nodes into machines. Nodes with the same host id are one machine. A node
 * without one (it paired before host ids) joins the one host-id machine with its owner, OS and name,
 * or else the other such nodes with that owner, OS and name; when two host-id machines share that
 * name it stays apart, because the guess would be ambiguous. Two different host ids never merge,
 * whatever they are called. Forgotten nodes stay apart. `nodes` is in pairing order, and a
 * machine's key is its first node's.
 */
export function runtimeNodeMachines(
  nodes: readonly RuntimeNodeMachineCandidate[]
): Map<string, RuntimeNodeMachine> {
  const machines = new Map<string, RuntimeNodeMachine>()
  const listed = nodes.filter((node) => node.forgottenAt === null)
  for (const node of nodes) {
    if (node.forgottenAt !== null) machines.set(node.id, { key: node.id, matchedBy: 'single' })
  }
  // Host-id machines, and the names each one goes by.
  const hostKeys = new Map<string, string>()
  const hostsByName = new Map<string, Set<string>>()
  for (const node of listed) {
    if (node.hostId === null) continue
    const key = hostKeys.get(node.hostId) ?? `host:${node.id}`
    hostKeys.set(node.hostId, key)
    machines.set(node.id, { key, matchedBy: 'host' })
    const name = runtimeNodeNameKey(node)
    hostsByName.set(name, (hostsByName.get(name) ?? new Set()).add(node.hostId))
  }
  const unhosted = new Map<string, string[]>()
  for (const node of listed) {
    if (node.hostId !== null) continue
    const name = runtimeNodeNameKey(node)
    const hosts = hostsByName.get(name)
    if (hosts?.size === 1) {
      const [hostId] = hosts
      machines.set(node.id, { key: hostKeys.get(hostId!)!, matchedBy: 'name' })
      continue
    }
    if (hosts && hosts.size > 1) {
      machines.set(node.id, { key: node.id, matchedBy: 'single' })
      continue
    }
    unhosted.set(name, [...(unhosted.get(name) ?? []), node.id])
  }
  for (const ids of unhosted.values()) {
    const key = `name:${ids[0]}`
    for (const id of ids) {
      machines.set(
        id,
        ids.length > 1 ? { key, matchedBy: 'name' } : { key: id, matchedBy: 'single' }
      )
    }
  }
  return machines
}
