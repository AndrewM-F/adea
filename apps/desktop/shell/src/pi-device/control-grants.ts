// Who may control this machine: the grants this machine holds and enforces for the peers that send
// it commands (adea#313). Every machine is a node; control is a grant the controlled machine keeps,
// never something the controller asserts. A peer reaches this machine through a direct pairing
// (`adea serve --listen`), an account keyring, or SSH, and each grant records which.
//
// The store is one small JSON file in the data directory, written in full through a flushed
// temporary file and a rename (durable-file.ts), so a crash leaves the old file or the new one. A
// file that does not parse is refused rather than replaced: replacing it would forget every
// revocation it recorded, so the gate (control-gate.ts) then refuses every peer until it is fixed.
//
// Access names are what the person reads: `full` runs work (the keyring's command scope), `view`
// only reads history (its `content` scope). A revoked grant stays listed with its revocation time;
// only a new approval on this machine grants the same peer again.
//
// The shape follows T3 Code's peer links (one-way links, a checkbox for the reverse link, the
// target approving and owning revocation), rebuilt here without its code.
//
// A grant may name a `target`: an SSH machine this computer dials (`ssh:<name>`). Dev work a peer
// sends here can reach that machine's folders, so it needs a grant naming it as well as one on
// this machine; this machine's person always has full reach there, since the SSH key is theirs.
// A grant without a target is about this machine, as every grant was before targets.
import {
  parseFolderHostId,
  type FolderHostId,
} from '../../../../../packages/types/src/machine-host'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

import { withChangeLock } from '../change-lock'
import { writeFileDurably } from '../durable-file'
import { createCachedFileState } from './file-state-cache'

/** What a grant lets its peer do: `full` runs work here, `view` only reads history. */
export type ControlAccess = 'full' | 'view'
/**
 * Which way control goes between this machine and the peer, as chosen while connecting:
 * `it-controls-this` the peer controls this machine, `both` it does and this machine also holds a link
 * that controls the peer (a second grant, approved over there).
 */
export type ControlDirection = 'it-controls-this' | 'both'
/**
 * What the peer is: another machine, a browser, phone or app session, or the workspace's Octy
 * (octy-identity.ts), which acts with a key of its own rather than its host machine's.
 */
export type ControlPeerKind = 'machine' | 'session' | 'octy'
const PEER_KIND: ReadonlySet<string> = new Set(['machine', 'session', 'octy'])

/**
 * The peer id a workspace's Octy is granted under. It names the workspace, not a key: the machine
 * that runs Octy can change (Settings › Octy › Runs on) and each one signs with a key of its own,
 * so a grant made once keeps counting for Octy wherever it runs.
 */
export function octyPeerId(workspaceId: string): string {
  return `octy:${workspaceId}`
}

/** What Octy's grants are listed as. */
export const OCTY_PEER_LABEL = 'Octy'
/** How the peer reaches this machine. */
export type ControlVia = 'direct' | 'account' | 'ssh'

export type ControlGrant = Readonly<{
  id: string
  /**
   * `key:<senderKeyId>` for a session key, `device:<deviceId>` for another machine's own key,
   * `octy:<workspaceId>` for the workspace's Octy (`octyPeerId`).
   */
  peerId: string
  peerLabel: string
  /** The code the person compares (the peer key's fingerprint), when the peer has one. */
  peerCode?: string
  /** Whether the peer is another machine, a session or Octy; unknown on old grants. */
  peerKind?: ControlPeerKind
  /** The workspace the peer's keyring entry belongs to (direct pairings have their own). */
  workspaceId: string
  access: ControlAccess
  direction: ControlDirection
  via: ControlVia
  grantedAt: string
  /**
   * The SSH machine (`ssh:<name>`) the grant covers; absent for this machine. A target grant only
   * counts while the peer also holds a live grant on this machine.
   */
  target?: SshTarget
  /** Set when the grant came from the first run with grants, not from an approval here. */
  migrated?: true
  revokedAt?: string
}>

/** A grant target: an SSH machine this computer reaches. */
export type SshTarget = FolderHostId & `ssh:${string}`

/** Whether a value is an SSH machine's host id, in its one canonical spelling. */
export function isSshTarget(value: unknown): value is SshTarget {
  return parseFolderHostId(value)?.kind === 'ssh'
}

/** The `migrated` scope recorded once this machine's controllers were carried onto its SSH machines. */
export const SSH_TARGETS_MIGRATION = 'ssh-targets'

/** The keyring scope an access maps to (`@adea-ai/runtime-gateway-protocol` keyring entries). */
export function controlAccessScope(access: ControlAccess): 'commands' | 'content' {
  return access === 'full' ? 'commands' : 'content'
}

/**
 * The access a keyring entry's scope gives (absent scope: commands). `own` is full access too: the
 * protocol lets such a key command only a machine of the same person.
 */
export function controlAccessFromScope(scope: 'content' | 'own' | undefined): ControlAccess {
  return scope === 'content' ? 'view' : 'full'
}

export class ControlGrantStoreError extends Error {
  constructor(readonly code: 'CONTROL_GRANTS_CORRUPT' | 'CONTROL_GRANT_UNKNOWN') {
    super(code)
    this.name = 'ControlGrantStoreError'
  }
}

/** Where a machine keeps its grants. */
export function controlGrantsPath(dataDir: string): string {
  return join(dataDir, 'components', 'machines', 'control-grants.json')
}

const FILE_VERSION = 1
const MAX_GRANTS = 4_096
const ACCESS: ReadonlySet<string> = new Set(['full', 'view'])
const DIRECTION: ReadonlySet<string> = new Set(['it-controls-this', 'both'])
const VIA: ReadonlySet<string> = new Set(['direct', 'account', 'ssh'])

type StoreFile = Readonly<{
  version: 1
  grants: readonly ControlGrant[]
  /** Scopes (`account:<workspace>`, `direct:<workspace>`) whose existing peers were carried in. */
  migrated: readonly string[]
  /**
   * When this machine first ran a control gate. Only keys approved before it are carried in
   * without asking (round-2 N7).
   */
  installedAt?: string
}>

const str = (value: unknown, max = 256): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max

function parseGrant(value: unknown): ControlGrant | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const item = value as Record<string, unknown>
  if (
    !str(item.id, 64) ||
    !str(item.peerId) ||
    !str(item.peerLabel, 128) ||
    !str(item.workspaceId, 128) ||
    !ACCESS.has(item.access as string) ||
    !DIRECTION.has(item.direction as string) ||
    !VIA.has(item.via as string) ||
    !str(item.grantedAt, 64) ||
    (item.peerCode !== undefined && !str(item.peerCode, 128)) ||
    (item.peerKind !== undefined && !PEER_KIND.has(item.peerKind as string)) ||
    (item.target !== undefined && !isSshTarget(item.target)) ||
    (item.migrated !== undefined && item.migrated !== true) ||
    (item.revokedAt !== undefined && !str(item.revokedAt, 64))
  )
    return undefined
  return {
    id: item.id,
    peerId: item.peerId,
    peerLabel: item.peerLabel,
    ...(item.peerCode === undefined ? {} : { peerCode: item.peerCode as string }),
    ...(item.peerKind === undefined ? {} : { peerKind: item.peerKind as ControlPeerKind }),
    workspaceId: item.workspaceId,
    access: item.access as ControlAccess,
    direction: item.direction as ControlDirection,
    via: item.via as ControlVia,
    grantedAt: item.grantedAt,
    ...(item.target === undefined ? {} : { target: item.target as SshTarget }),
    ...(item.migrated ? { migrated: true as const } : {}),
    ...(item.revokedAt === undefined ? {} : { revokedAt: item.revokedAt as string }),
  }
}

/** Cached values must stay as they were read: a caller cannot mutate the store's view in place. */
function freezeFile(file: StoreFile): StoreFile {
  for (const grant of file.grants) if (!Object.isFrozen(grant)) Object.freeze(grant)
  if (!Object.isFrozen(file.grants)) Object.freeze(file.grants)
  if (!Object.isFrozen(file.migrated)) Object.freeze(file.migrated)
  return Object.freeze(file)
}

function parseFile(text: string): StoreFile {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new ControlGrantStoreError('CONTROL_GRANTS_CORRUPT')
  }
  const file = value as {
    version?: unknown
    grants?: unknown
    migrated?: unknown
    installedAt?: unknown
  } | null
  if (
    file?.version !== FILE_VERSION ||
    (file.installedAt !== undefined &&
      (!str(file.installedAt, 64) || Number.isNaN(Date.parse(file.installedAt)))) ||
    !Array.isArray(file.grants) ||
    file.grants.length > MAX_GRANTS ||
    !Array.isArray(file.migrated) ||
    !file.migrated.every((scope) => str(scope))
  )
    throw new ControlGrantStoreError('CONTROL_GRANTS_CORRUPT')
  const grants: ControlGrant[] = []
  for (const entry of file.grants) {
    const grant = parseGrant(entry)
    // One bad entry could be a revocation: the whole file is refused, never read around it.
    if (!grant) throw new ControlGrantStoreError('CONTROL_GRANTS_CORRUPT')
    grants.push(grant)
  }
  return freezeFile({
    version: FILE_VERSION,
    grants,
    migrated: file.migrated as string[],
    ...(file.installedAt === undefined ? {} : { installedAt: file.installedAt as string }),
  })
}

const live = (grant: ControlGrant) => grant.revokedAt === undefined
/** Whether a grant is about this machine (no target) or the named one. */
const on = (grant: ControlGrant, target: SshTarget | undefined) => grant.target === target

/** A grant to add: the store gives it its id and time. */
export type ControlGrantInput = Omit<ControlGrant, 'id' | 'grantedAt' | 'revokedAt' | 'migrated'>

export type ControlGrantStore = ReturnType<typeof createControlGrantStore>

/**
 * How long a change waits for another process's change, and when its lock is a crash's. The app and
 * `adea serve` both change serve's grants, and one written over the other would bring back an
 * access just revoked. A lock that stays held never stops the change itself.
 */
const CHANGE_LOCK = { waitMs: 1_000, staleMs: 10_000 } as const

/**
 * The store over one file. Reads go to disk each time (the file is small and another process, the
 * CLI, may have changed it); every change is a full rewrite of what was just read.
 */
export function createControlGrantStore(options: Readonly<{ path: string; now?: () => Date }>) {
  const now = options.now ?? (() => new Date())
  // Read on every command and settings round, while another process may change it: parsed once per
  // unchanged file identity instead of on every lookup.
  const state = createCachedFileState<StoreFile>({
    path: options.path,
    missing: () => freezeFile({ version: FILE_VERSION, grants: [], migrated: [] }),
    parse: parseFile,
    unreadable: (error) =>
      error instanceof ControlGrantStoreError
        ? error
        : new ControlGrantStoreError('CONTROL_GRANTS_CORRUPT'),
  })
  const read = (): StoreFile => state.get()
  const write = (file: StoreFile) => {
    writeFileDurably(options.path, `${JSON.stringify(file, null, 2)}\n`, {
      mode: 0o600,
      directoryMode: 0o700,
    })
    freezeFile(file)
    // Never trust the unvalidated snapshot: the next read must check the persisted bytes (including
    // the size and every entry), then keep them warm while the file stays unchanged.
    state.invalidate()
  }

  /**
   * Adds or renews a live grant for the peer, replacing any live one it had in that workspace on
   * the same machine. A denied one is written revoked, in the same single write.
   */
  const put = (
    file: StoreFile,
    input: ControlGrantInput,
    answer: 'granted' | 'denied'
  ): ControlGrant => {
    const at = now().toISOString()
    const grant: ControlGrant = {
      id: randomUUID(),
      ...input,
      grantedAt: at,
      ...(answer === 'denied' ? { revokedAt: at } : {}),
    }
    const kept = file.grants.filter(
      (entry) =>
        !(
          entry.peerId === input.peerId &&
          entry.workspaceId === input.workspaceId &&
          on(entry, input.target) &&
          live(entry)
        )
    )
    write({ ...file, grants: [...kept, grant] })
    return grant
  }

  const store = {
    path: options.path,
    /** Every grant, live and revoked, oldest first. Throws when the file cannot be read. */
    list(): readonly ControlGrant[] {
      return read().grants
    },
    /**
     * The newest grant on this machine for a peer in a workspace, live or revoked; undefined when
     * none was ever made. A live grant wins over an older revoked one. Grants on SSH machines are
     * never this machine's.
     */
    find(peerId: string, workspaceId: string): ControlGrant | undefined {
      let last: ControlGrant | undefined
      for (const grant of read().grants) {
        if (grant.peerId !== peerId || grant.workspaceId !== workspaceId || !on(grant, undefined))
          continue
        if (live(grant)) return grant
        last = grant
      }
      return last
    },
    /** The peer's live grant on an SSH machine, in any workspace; undefined when it has none. */
    findOn(peerId: string, target: SshTarget): ControlGrant | undefined {
      const grants = read().grants
      for (let index = grants.length - 1; index >= 0; index -= 1) {
        const grant = grants[index]!
        if (grant.peerId === peerId && on(grant, target) && live(grant)) return grant
      }
      return undefined
    },
    /** Records a grant approved on this machine. */
    grant(input: ControlGrantInput): ControlGrant {
      return put(read(), input, 'granted')
    },
    /**
     * Records that this machine's person denied the peer: a grant that was never live. Written at
     * once, so a crash or a full disk cannot leave a denied peer with access.
     */
    deny(input: ControlGrantInput): ControlGrant {
      return put(read(), input, 'denied')
    },
    /** Revokes one grant by id; a grant already revoked stays as it was. */
    revoke(id: string): ControlGrant {
      const file = read()
      const found = file.grants.find((grant) => grant.id === id)
      if (!found) throw new ControlGrantStoreError('CONTROL_GRANT_UNKNOWN')
      if (!live(found)) return found
      const revoked: ControlGrant = { ...found, revokedAt: now().toISOString() }
      write({ ...file, grants: file.grants.map((grant) => (grant.id === id ? revoked : grant)) })
      return revoked
    },
    /** Records which way control goes for one grant (`both` once this machine links back). */
    setDirection(id: string, direction: ControlDirection): ControlGrant {
      const file = read()
      const found = file.grants.find((grant) => grant.id === id)
      if (!found) throw new ControlGrantStoreError('CONTROL_GRANT_UNKNOWN')
      if (found.direction === direction) return found
      const next: ControlGrant = { ...found, direction }
      write({ ...file, grants: file.grants.map((grant) => (grant.id === id ? next : grant)) })
      return next
    },
    /**
     * Names one grant's peer as the person knows it (the machine's name), in place of the code it
     * was first listed under. Only the label and kind change; access and revocation stay as they are.
     */
    describe(id: string, peer: Readonly<{ peerLabel: string; peerKind?: ControlPeerKind }>) {
      const file = read()
      const found = file.grants.find((grant) => grant.id === id)
      if (!found) throw new ControlGrantStoreError('CONTROL_GRANT_UNKNOWN')
      const peerLabel = peer.peerLabel.slice(0, 128)
      if (found.peerLabel === peerLabel && found.peerKind === (peer.peerKind ?? found.peerKind))
        return found
      const next: ControlGrant = {
        ...found,
        peerLabel,
        ...(peer.peerKind ? { peerKind: peer.peerKind } : {}),
      }
      write({ ...file, grants: file.grants.map((grant) => (grant.id === id ? next : grant)) })
      return next
    },
    /** Revokes every live grant a peer holds in a workspace; answers how many. */
    revokePeer(peerId: string, workspaceId: string): number {
      const file = read()
      const at = now().toISOString()
      let count = 0
      const grants = file.grants.map((grant) => {
        if (grant.peerId !== peerId || grant.workspaceId !== workspaceId || !live(grant))
          return grant
        count += 1
        return { ...grant, revokedAt: at }
      })
      if (count > 0) write({ ...file, grants })
      return count
    },
    /**
     * Revokes every live grant on an SSH machine, for when it is removed: another host added later
     * under the same name starts with none.
     */
    revokeTarget(target: SshTarget): void {
      const file = read()
      if (!file.grants.some((grant) => on(grant, target) && live(grant))) return
      const at = now().toISOString()
      write({
        ...file,
        grants: file.grants.map((grant) =>
          on(grant, target) && live(grant) ? { ...grant, revokedAt: at } : grant
        ),
      })
    },
    /**
     * When this machine first ran a control gate, in ms; the first call records now. Keys
     * approved after it are never carried in, so they reach the ask (round-2 N7).
     */
    installedAt(): number {
      const file = read()
      if (file.installedAt !== undefined) return Date.parse(file.installedAt)
      const at = now()
      write({ ...file, installedAt: at.toISOString() })
      return at.getTime()
    },
    /** Whether the peers that existed before grants were carried in for this scope. */
    migrated(scope: string): boolean {
      return read().migrated.includes(scope)
    },
    /**
     * The first run with grants for a scope: every peer already approved there keeps its access, as
     * a grant marked migrated, so nothing that worked stops working. Runs once per scope; a peer
     * that already has a grant (live or revoked) is left as it is.
     */
    migrate(scope: string, peers: readonly ControlGrantInput[]): number {
      const file = read()
      if (file.migrated.includes(scope)) return 0
      const at = now().toISOString()
      const known = new Set(
        file.grants
          .filter((grant) => on(grant, undefined))
          .map((grant) => `${grant.workspaceId}\0${grant.peerId}`)
      )
      const added: ControlGrant[] = []
      for (const peer of peers) {
        const key = `${peer.workspaceId}\0${peer.peerId}`
        if (known.has(key)) continue
        known.add(key)
        added.push({ id: randomUUID(), ...peer, grantedAt: at, migrated: true })
      }
      write({ ...file, grants: [...file.grants, ...added], migrated: [...file.migrated, scope] })
      return added.length
    },
    /**
     * The first run with SSH machine grants: every live `full` controller of this machine (from
     * this store and any other passed in, such as `adea serve`'s) keeps reaching each SSH machine
     * already added, as a grant marked migrated, so nothing that worked stops working. Runs once;
     * a peer that already has a grant on a machine (live or revoked) is left as it is. Controllers
     * approved later get no SSH reach until it is granted here.
     */
    migrateTargets(controllers: readonly ControlGrant[], targets: readonly SshTarget[]): number {
      const file = read()
      if (file.migrated.includes(SSH_TARGETS_MIGRATION)) return 0
      const at = now().toISOString()
      const known = new Set(
        file.grants.flatMap((grant) => (grant.target ? [`${grant.target}\0${grant.peerId}`] : []))
      )
      const added: ControlGrant[] = []
      for (const controller of [...file.grants, ...controllers]) {
        if (!live(controller) || controller.target || controller.access !== 'full') continue
        for (const target of targets) {
          const key = `${target}\0${controller.peerId}`
          if (known.has(key)) continue
          known.add(key)
          added.push(targetGrant(controller, target, 'full', at, true))
        }
      }
      write({
        ...file,
        grants: [...file.grants, ...added],
        migrated: [...file.migrated, SSH_TARGETS_MIGRATION],
      })
      return added.length
    },
    /**
     * Gives one of this machine's controllers access to an SSH machine, or changes it; the grant
     * renews any live one the peer had there. Never wider than the controller has here.
     */
    grantOn(controller: ControlGrant, target: SshTarget, access: ControlAccess): ControlGrant {
      if (controller.target || !live(controller))
        throw new ControlGrantStoreError('CONTROL_GRANT_UNKNOWN')
      const file = read()
      const grant = targetGrant(
        controller,
        target,
        controller.access === 'view' ? 'view' : access,
        now().toISOString(),
        false
      )
      const kept = file.grants.filter(
        (entry) => !(entry.peerId === controller.peerId && on(entry, target) && live(entry))
      )
      write({ ...file, grants: [...kept, grant] })
      return grant
    },
  }
  const alone =
    <A extends unknown[], R>(change: (...input: A) => R) =>
    (...input: A): R =>
      withChangeLock(`${options.path}.lock`, () => change(...input), CHANGE_LOCK)
  return {
    ...store,
    grant: alone(store.grant),
    deny: alone(store.deny),
    revoke: alone(store.revoke),
    setDirection: alone(store.setDirection),
    describe: alone(store.describe),
    revokePeer: alone(store.revokePeer),
    installedAt: alone(store.installedAt),
    migrate: alone(store.migrate),
    migrateTargets: alone(store.migrateTargets),
    grantOn: alone(store.grantOn),
  }
}

/** A controller's grant carried onto an SSH machine: the same peer, named the same way. */
function targetGrant(
  controller: ControlGrant,
  target: SshTarget,
  access: ControlAccess,
  grantedAt: string,
  migrated: boolean
): ControlGrant {
  return {
    id: randomUUID(),
    peerId: controller.peerId,
    peerLabel: controller.peerLabel,
    ...(controller.peerCode ? { peerCode: controller.peerCode } : {}),
    ...(controller.peerKind ? { peerKind: controller.peerKind } : {}),
    workspaceId: controller.workspaceId,
    access,
    direction: 'it-controls-this',
    via: controller.via,
    grantedAt,
    target,
    ...(migrated ? { migrated: true as const } : {}),
  }
}
