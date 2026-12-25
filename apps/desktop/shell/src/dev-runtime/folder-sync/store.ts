// What folder sync keeps on disk (adea#317), one file per scope beside the other Dev Runtime
// stores, each written whole through a temporary file and a rename:
//
// - `pairs-<scope>.json`: the pairs this computer runs. Each names the project here, the machine
//   (its direct machine id), the project there, the mode, and its base: what both folders held
//   after the last round that settled each file. The base is the pair's own cursor, so no two
//   pairs ever share one and a file event can only reach the folder its pair names.
// - `accepted-<scope>.json`: the pairs this machine accepted from another one. Each binds one
//   pair id to one controller (the grant's peer id) and one project here. It is the pair's
//   revocable grant: removing it (Off in Settings here) refuses that pair's next request.
//
// Version 1. A file of a later version is refused and never rewritten.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import type { Scope } from '../../../../../../packages/types/src/dev-runtime'
import {
  FOLDER_SYNC_ISSUE_KINDS,
  FOLDER_SYNC_PAIRS_MAX,
  folderSyncPath,
  isFolderSyncId,
  isSha256,
  type FolderSyncActiveMode,
  type FolderSyncIssue,
} from '../../../../../../packages/types/src/folder-sync'
import type { PairBase } from './round'
import { isRecord } from '../../is-record'

const SCHEMA_VERSION = 1

export class FolderSyncStoreError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FolderSyncStoreError'
  }
}

/** A pair this computer runs. */
export type StoredPair = Readonly<{
  pairId: string
  mode: FolderSyncActiveMode
  projectId: string
  machineId: string
  remoteProjectId: string
  /** The folder here that the base describes; a project can move to another one. */
  path?: string
  /** The folder there, as the other machine named it when it accepted the pair. */
  remotePath?: string
  createdAt: string
  lastSyncedAt?: string
  issues: readonly FolderSyncIssue[]
}>

/** A pair another machine runs into a folder here. */
type AcceptedPair = Readonly<{
  pairId: string
  mode: FolderSyncActiveMode
  projectId: string
  /** The controller's grant id here (`key:<senderKeyId>`) and its name. */
  peerId: string
  peerLabel: string
  /** The folder the pair was accepted for; a project can move to another one. */
  path?: string
  acceptedAt: string
  lastSeenAt?: string
}>

const scopeDigest = (scope: Scope) =>
  createHash('sha256')
    .update(JSON.stringify([scope.accountId, scope.workspaceId, scope.runtimeNodeId]))
    .digest('hex')

export function folderSyncDir(dataDir: string): string {
  return join(dataDir, 'dev-runtime', 'folder-sync')
}

const text = (value: unknown, max: number) =>
  typeof value === 'string' && value.length > 0 && value.length <= max
const isMode = (value: unknown) => value === 'git' || value === 'files'
function validIssue(value: unknown): value is FolderSyncIssue {
  if (!isRecord(value)) return false
  return (
    (FOLDER_SYNC_ISSUE_KINDS as readonly string[]).includes(value.kind as string) &&
    text(value.at, 64) &&
    (value.path === undefined || !!folderSyncPath(value.path)) &&
    (value.copy === undefined || !!folderSyncPath(value.copy)) &&
    (value.side === undefined || value.side === 'this' || value.side === 'peer')
  )
}

function validPair(value: unknown): value is StoredPair {
  if (!isRecord(value)) return false
  return (
    isFolderSyncId(value.pairId) &&
    isMode(value.mode) &&
    isFolderSyncId(value.projectId) &&
    text(value.machineId, 64) &&
    isFolderSyncId(value.remoteProjectId) &&
    (value.path === undefined || text(value.path, 4096)) &&
    (value.remotePath === undefined || text(value.remotePath, 4096)) &&
    text(value.createdAt, 64) &&
    (value.lastSyncedAt === undefined || text(value.lastSyncedAt, 64)) &&
    Array.isArray(value.issues) &&
    value.issues.every(validIssue)
  )
}

function validAccepted(value: unknown): value is AcceptedPair {
  if (!isRecord(value)) return false
  return (
    isFolderSyncId(value.pairId) &&
    isMode(value.mode) &&
    isFolderSyncId(value.projectId) &&
    text(value.peerId, 300) &&
    text(value.peerLabel, 128) &&
    (value.path === undefined || text(value.path, 4096)) &&
    text(value.acceptedAt, 64) &&
    (value.lastSeenAt === undefined || text(value.lastSeenAt, 64))
  )
}

function validBase(value: unknown): value is PairBase {
  if (!isRecord(value) || !isRecord(value.files)) return false
  const { copied } = value
  if (
    copied !== undefined &&
    !(Array.isArray(copied) && copied.every((path) => folderSyncPath(path)))
  )
    return false
  return Object.entries(value.files).every(
    ([path, facts]) =>
      !!folderSyncPath(path) &&
      isRecord(facts) &&
      isSha256(facts.h) &&
      (facts.x === undefined || facts.x === true)
  )
}

function readList<T>(path: string, key: string, valid: (value: unknown) => value is T): T[] {
  if (!existsSync(path)) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new FolderSyncStoreError('the folder sync file is not JSON')
  }
  if (!isRecord(parsed)) throw new FolderSyncStoreError('the folder sync file is not an object')
  if (parsed.schemaVersion !== SCHEMA_VERSION)
    throw new FolderSyncStoreError(
      `the folder sync file has version ${String(parsed.schemaVersion)}, which this build cannot read`
    )
  const list = parsed[key]
  if (!Array.isArray(list) || !list.every(valid))
    throw new FolderSyncStoreError('the folder sync file has an entry this build cannot read')
  return list
}

function writeWhole(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, JSON.stringify(value, null, 2), { mode: 0o600 })
  renameSync(temporary, path)
}

export type FolderSyncPairStore = Readonly<{
  list(): readonly StoredPair[]
  get(pairId: string): StoredPair | undefined
  put(pair: StoredPair): StoredPair
  remove(pairId: string): StoredPair | undefined
  base(pairId: string): PairBase
  setBase(pairId: string, base: PairBase): void
}>

export function createFolderSyncPairStore(input: {
  dataDir: string
  scope: Scope
}): FolderSyncPairStore {
  const directory = folderSyncDir(input.dataDir)
  const path = join(directory, `pairs-${scopeDigest(input.scope)}.json`)
  const basePath = (pairId: string) => join(directory, 'bases', `${pairId}.json`)
  const load = () => readList(path, 'pairs', validPair)
  const save = (pairs: readonly StoredPair[]) =>
    writeWhole(path, { schemaVersion: SCHEMA_VERSION, pairs })
  return {
    list: load,
    get: (pairId) => load().find((pair) => pair.pairId === pairId),
    put(pair) {
      if (!validPair(pair)) throw new FolderSyncStoreError('that pair cannot be stored')
      const pairs = load()
      const index = pairs.findIndex((item) => item.pairId === pair.pairId)
      if (index === -1 && pairs.length >= FOLDER_SYNC_PAIRS_MAX)
        throw new FolderSyncStoreError('this computer syncs as many folders as it can')
      save(index === -1 ? [...pairs, pair] : pairs.map((item, at) => (at === index ? pair : item)))
      return pair
    },
    remove(pairId) {
      const pairs = load()
      const found = pairs.find((pair) => pair.pairId === pairId)
      if (!found) return undefined
      save(pairs.filter((pair) => pair.pairId !== pairId))
      rmSync(basePath(pairId), { force: true })
      return found
    },
    base(pairId) {
      if (!isFolderSyncId(pairId)) return { files: {} }
      const file = basePath(pairId)
      if (!existsSync(file)) return { files: {} }
      let parsed: unknown
      try {
        parsed = JSON.parse(readFileSync(file, 'utf8'))
      } catch {
        throw new FolderSyncStoreError('the pair base is not JSON')
      }
      if (!isRecord(parsed) || parsed.schemaVersion !== SCHEMA_VERSION || !validBase(parsed.base))
        throw new FolderSyncStoreError('the pair base cannot be read')
      return parsed.base
    },
    setBase(pairId, base) {
      if (!isFolderSyncId(pairId) || !validBase(base))
        throw new FolderSyncStoreError('that base cannot be stored')
      writeWhole(basePath(pairId), { schemaVersion: SCHEMA_VERSION, base })
    },
  }
}

export type FolderSyncAcceptedStore = Readonly<{
  list(): readonly AcceptedPair[]
  find(pairId: string): AcceptedPair | undefined
  put(pair: AcceptedPair): AcceptedPair
  remove(pairId: string): AcceptedPair | undefined
}>

export function createFolderSyncAcceptedStore(input: {
  dataDir: string
  scope: Scope
}): FolderSyncAcceptedStore {
  const path = join(folderSyncDir(input.dataDir), `accepted-${scopeDigest(input.scope)}.json`)
  const load = () => readList(path, 'accepted', validAccepted)
  const save = (accepted: readonly AcceptedPair[]) =>
    writeWhole(path, { schemaVersion: SCHEMA_VERSION, accepted })
  return {
    list: load,
    find: (pairId) => load().find((pair) => pair.pairId === pairId),
    put(pair) {
      if (!validAccepted(pair)) throw new FolderSyncStoreError('that pair cannot be stored')
      const accepted = load()
      const index = accepted.findIndex((item) => item.pairId === pair.pairId)
      if (index === -1 && accepted.length >= FOLDER_SYNC_PAIRS_MAX)
        throw new FolderSyncStoreError('this machine syncs as many folders as it can')
      save(
        index === -1
          ? [...accepted, pair]
          : accepted.map((item, at) => (at === index ? pair : item))
      )
      return pair
    },
    remove(pairId) {
      const accepted = load()
      const found = accepted.find((pair) => pair.pairId === pairId)
      if (!found) return undefined
      save(accepted.filter((pair) => pair.pairId !== pairId))
      return found
    },
  }
}
