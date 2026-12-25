// What Adea knows about a machine beyond its connection: the person's nickname
// for it, what kind of computer it is, which way control goes, and the default
// execution mode for sessions this computer starts there (adea#325). Herdr Core
// keeps SSH machines by name and the direct-pairing store keeps paired ones by
// id; neither is changed for this. It lives in a small JSON file beside the
// approved roots (`<dataDir>/dev-runtime/ssh/machines.json`).
//
// Removing an SSH machine leaves a tombstone (the host it was added from), so
// the add flow can still list that host but "Add all" skips it; adding the host
// again clears it. The pattern follows Orca's RemovedSshTargetTombstone
// (https://github.com/stablyai/orca, src/shared/remote-runtime/ssh/ssh-types.ts
// at d219a087441e7bf0f339d558561082fb8d5cfa54), MIT License, Copyright (c) 2026
// Lovecast Inc.; see NOTICE.
import {
  MACHINE_DIRECTIONS,
  MACHINE_KINDS,
  sanitizeMachineLabel,
  type MachineDescription,
  type MachineDirection,
  type MachineKind,
} from '../../../../../packages/types/src/dev-runtime'
import { isAdeaHostKeySha256, isHerdrCoreId } from '../../../../../packages/types/src/machine-host'
import { isExecutionMode } from '../../../../../packages/types/src/execution-mode'
import { openStateFile } from '../state-file'

/** Which store a machine belongs to: an SSH machine by its Core name, a paired one by its id. */
type MachineRef = Readonly<{ ssh: string }> | Readonly<{ direct: string }>

/** An SSH machine that was removed: the host it was added from, kept so Add all skips it. */
type MachineTombstone = Readonly<{
  name: string
  host: string
  nickname?: string
  removedAt: string
}>

type StoredEntry = MachineDescription & Readonly<{ host?: string }>

export type MachineMeta = {
  describe(ref: MachineRef): MachineDescription
  linkedHostKey(coreId: string): string | undefined
  /** Records a pairing completed using an invitation obtained over this authenticated Core. */
  linkHostKey(coreId: string, keySha256: string): void
  /** The host an SSH machine was added from, when Adea added it. */
  hostOf(name: string): string | undefined
  /** Records what the person chose; undefined fields are left as they were. */
  set(ref: MachineRef, patch: MachineDescription & { host?: string }): MachineDescription
  rename(name: string, newName: string): void
  /** Forgets a machine; an SSH machine with a known host leaves a tombstone. */
  forget(ref: MachineRef): void
  tombstones(): readonly MachineTombstone[]
  /** The host is being added again: its tombstone goes. */
  revive(host: string): void
}

/** Old tombstones go first once there are more than this. */
const MAX_TOMBSTONES = 50

function isKind(value: unknown): value is MachineKind {
  return (MACHINE_KINDS as readonly unknown[]).includes(value)
}

function isDirection(value: unknown): value is MachineDirection {
  return (MACHINE_DIRECTIONS as readonly unknown[]).includes(value)
}

/** Only fields that would pass the wire decoder are kept from disk. */
function cleanEntry(value: unknown): StoredEntry | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = value as Record<string, unknown>
  const nickname = sanitizeMachineLabel(raw.nickname)
  return {
    ...(nickname !== undefined ? { nickname } : {}),
    ...(isKind(raw.kind) ? { kind: raw.kind } : {}),
    ...(isDirection(raw.direction) ? { direction: raw.direction } : {}),
    ...(isExecutionMode(raw.executionMode) ? { executionMode: raw.executionMode } : {}),
    ...(typeof raw.host === 'string' && raw.host.length > 0 ? { host: raw.host } : {}),
  }
}

function keyOf(ref: MachineRef): string {
  return 'ssh' in ref ? `ssh:${ref.ssh}` : `direct:${ref.direct}`
}

function described(entry: StoredEntry | undefined): MachineDescription {
  if (!entry) return {}
  return {
    ...(entry.nickname !== undefined ? { nickname: entry.nickname } : {}),
    ...(entry.kind !== undefined ? { kind: entry.kind } : {}),
    ...(entry.direction !== undefined ? { direction: entry.direction } : {}),
    ...(entry.executionMode !== undefined ? { executionMode: entry.executionMode } : {}),
  }
}

export function createMachineMeta(input: { storePath: string; now?: () => number }): MachineMeta {
  const now = input.now ?? Date.now
  let entries = new Map<string, StoredEntry>()
  let linkedHostKeys = new Map<string, string>()
  let removed: MachineTombstone[] = []
  const file = openStateFile(input.storePath, {
    label: 'What you set for your machines',
    versionKey: 'schemaVersion',
    newest: 1,
  })
  const record = (value: unknown): Record<string, unknown> => {
    if (value === undefined) return {}
    if (typeof value === 'object' && value !== null && !Array.isArray(value))
      return value as Record<string, unknown>
    file.markDamaged()
    return {}
  }
  if (file.value?.schemaVersion === 1) {
    for (const [coreId, digest] of Object.entries(record(file.value.linkedHostKeys)))
      if (isHerdrCoreId(coreId) && isAdeaHostKeySha256(digest)) linkedHostKeys.set(coreId, digest)
    for (const [key, value] of Object.entries(record(file.value.machines))) {
      const entry = cleanEntry(value)
      if (entry && /^(ssh|direct):/.test(key)) entries.set(key, entry)
    }
    removed = (Array.isArray(file.value.removed) ? file.value.removed : []).flatMap((item) => {
      const raw = item as Record<string, unknown> | null
      if (
        !raw ||
        typeof raw.name !== 'string' ||
        typeof raw.host !== 'string' ||
        typeof raw.removedAt !== 'string'
      )
        return []
      const nickname = sanitizeMachineLabel(raw.nickname)
      return [
        {
          name: raw.name,
          host: raw.host,
          removedAt: raw.removedAt,
          ...(nickname !== undefined ? { nickname } : {}),
        },
      ]
    })
  } else if (file.value) file.markDamaged()

  /**
   * Makes a change and saves it; one that could not be saved is undone. While the file refuses
   * writes, upkeep that follows a machine being added, renamed or removed lasts for this run
   * only: the machine change itself is already made and must not be reported as failed.
   */
  function change(apply: () => void, upkeep = true): void {
    if (upkeep && file.refusal) return apply()
    const before = { entries, linkedHostKeys, removed }
    entries = new Map(entries)
    linkedHostKeys = new Map(linkedHostKeys)
    try {
      apply()
      file.write(
        JSON.stringify(
          {
            schemaVersion: 1,
            machines: Object.fromEntries(entries),
            removed,
            linkedHostKeys: Object.fromEntries(linkedHostKeys),
          },
          null,
          2
        )
      )
    } catch (error) {
      ;({ entries, linkedHostKeys, removed } = before)
      throw error
    }
  }

  return {
    describe: (ref) => described(entries.get(keyOf(ref))),
    linkedHostKey: (coreId) => linkedHostKeys.get(coreId),
    linkHostKey(coreId, keySha256) {
      if (!isHerdrCoreId(coreId) || !isAdeaHostKeySha256(keySha256)) return
      change(() => linkedHostKeys.set(coreId, keySha256))
    },

    hostOf: (name) => entries.get(`ssh:${name}`)?.host,

    set(ref, patch) {
      const key = keyOf(ref)
      const previous = entries.get(key) ?? {}
      const nickname =
        patch.nickname !== undefined ? sanitizeMachineLabel(patch.nickname) : previous.nickname
      const next: StoredEntry = {
        ...(nickname !== undefined ? { nickname } : {}),
        ...((patch.kind ?? previous.kind) !== undefined
          ? { kind: patch.kind ?? previous.kind }
          : {}),
        ...((patch.direction ?? previous.direction) !== undefined
          ? { direction: patch.direction ?? previous.direction }
          : {}),
        ...((patch.executionMode ?? previous.executionMode) !== undefined
          ? { executionMode: patch.executionMode ?? previous.executionMode }
          : {}),
        ...((patch.host ?? previous.host) !== undefined
          ? { host: patch.host ?? previous.host }
          : {}),
      }
      change(() => entries.set(key, next), false)
      return described(next)
    },

    rename(name, newName) {
      const entry = entries.get(`ssh:${name}`)
      if (!entry) return
      change(() => {
        entries.delete(`ssh:${name}`)
        entries.set(`ssh:${newName}`, entry)
      })
    },

    forget(ref) {
      const key = keyOf(ref)
      const entry = entries.get(key)
      change(() => {
        entries.delete(key)
        if ('ssh' in ref && entry?.host) {
          removed = [
            ...removed.filter((tombstone) => tombstone.host !== entry.host),
            {
              name: ref.ssh,
              host: entry.host,
              removedAt: new Date(now()).toISOString(),
              ...(entry.nickname !== undefined ? { nickname: entry.nickname } : {}),
            },
          ].slice(-MAX_TOMBSTONES)
        }
      })
    },

    tombstones: () => removed,

    revive(host) {
      if (!removed.some((tombstone) => tombstone.host === host)) return
      change(() => {
        removed = removed.filter((tombstone) => tombstone.host !== host)
      })
    },
  }
}
