// The one repository registry store (ADR 0011, "The primary checkout is a
// worktree record"). `dev-runtime/repos/registry.json` is the single durable
// authority for repository records: the `dev.repo.*` providers prove and
// persist records here, and the worktree service reads (and, for the
// test/script `registerRepo` seam, writes) the same file. The former
// worktree-private `dev-runtime/worktrees/repos.json` is left unread on disk.
import { join } from 'node:path'

import type {
  RedactedRemote,
  Repo,
  RepoLayout,
} from '../../../../../../packages/types/src/dev-runtime'
import { DevAuthorityError, type DevScope } from '../authority'
import { createDurableJsonStore } from '../host-store'
import type { FileIdentityValue } from '../worktrees/identity'

/**
 * The registry store record. `remote` keeps the raw configured origin URL so
 * canonical identity can be re-proven later; every DTO redacts it
 * (`redactRemoteUrl`) and the secret never enters a reply, event, or log.
 * `fetchRemote` is the configured remote NAME the worktree service fetches
 * the base from (`origin` for adopted repositories). `lifecycle` is durable
 * repo truth: `ready` (proven), `stale` (the remote could not be re-proven at
 * the last refresh), `unavailable` (the canonical root was missing on disk at
 * the last refresh). `layout: 'bare_managed'` marks a remote-only project's
 * managed bare clone (ADR 0011): its `canonicalRoot` is the bare repository
 * under the owner-only managed root (and also its git common dir), it has no
 * primary working tree, and it carries no `rootBookmarkId` — every other
 * record names the bookmark that proves it.
 */
export type RepoRegistryRecord = Readonly<{
  id: string
  scope: DevScope
  kind: 'git' | 'folder'
  lifecycle: 'ready' | 'stale' | 'unavailable'
  canonicalRoot: string
  layout?: RepoLayout
  rootIdentity: FileIdentityValue
  gitCommonDirIdentity?: FileIdentityValue
  rootBookmarkId?: string
  remote?: string
  fetchRemote?: string
  defaultRef?: string
  credentialRefId?: string
  projectIds: readonly string[]
  version: number
  updatedAt: string
}>

const REPO_REGISTRY_STORE_FILE = join('dev-runtime', 'repos', 'registry.json')
const REPO_REGISTRY_SCHEMA_VERSION = 1

const corruptRecord = () =>
  new DevAuthorityError('corrupt_state', 'repository registry record failed to decode')

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

/** Structural decode of a stored record; anything else is `corrupt_state`. */
function validateStoredRecord(record: RepoRegistryRecord): void {
  if (
    typeof record !== 'object' ||
    record === null ||
    typeof record.id !== 'string' ||
    (record.kind !== 'git' && record.kind !== 'folder') ||
    (record.lifecycle !== 'ready' &&
      record.lifecycle !== 'stale' &&
      record.lifecycle !== 'unavailable') ||
    typeof record.canonicalRoot !== 'string' ||
    record.canonicalRoot.length < 1 ||
    (record.layout !== undefined && record.layout !== 'bare_managed') ||
    (record.layout === 'bare_managed'
      ? record.kind !== 'git' || record.rootBookmarkId !== undefined
      : typeof record.rootBookmarkId !== 'string') ||
    (record.fetchRemote !== undefined && typeof record.fetchRemote !== 'string') ||
    !Array.isArray(record.projectIds) ||
    record.projectIds.some((id) => typeof id !== 'string') ||
    !isPositiveInteger(record.version) ||
    typeof record.updatedAt !== 'string' ||
    typeof record.rootIdentity?.mtimeNs !== 'string' ||
    typeof record.rootIdentity?.size !== 'string'
  )
    throw corruptRecord()
}

export function createRepoRegistryStore(dataDir: string) {
  const store = createDurableJsonStore<RepoRegistryRecord>({
    file: join(dataDir, REPO_REGISTRY_STORE_FILE),
    schemaVersion: REPO_REGISTRY_SCHEMA_VERSION,
    label: 'repository registry',
  })

  function load(): RepoRegistryRecord[] {
    const records = [...store.load().records]
    for (const record of records) validateStoredRecord(record)
    return records
  }

  function save(records: readonly RepoRegistryRecord[]): void {
    store.save([...records])
  }

  function find(repoId: string): RepoRegistryRecord | undefined {
    return load().find((entry) => entry.id === repoId)
  }

  /** Drop one record (a managed clone after its proven deletion). */
  function remove(repoId: string): void {
    save(load().filter((entry) => entry.id !== repoId))
  }

  function upsert(next: RepoRegistryRecord): void {
    const records = load()
    const index = records.findIndex((entry) => entry.id === next.id)
    if (index >= 0) records[index] = next
    else records.push(next)
    save(records)
  }

  return Object.freeze({ load, save, find, upsert, remove })
}

/** The host an SSH remote belongs to: GitHub and GitLab also serve SSH on port 443 under a second
 *  name, and an SSH port says nothing about the host. */
function hostOverSsh(hostname: string): string {
  const host = hostname.toLowerCase()
  if (host === 'ssh.github.com') return 'github.com'
  return host === 'altssh.gitlab.com' ? 'gitlab.com' : host
}

/** Remote URLs are redacted before any DTO: embedded user-info is removed
 *  while full nested namespace paths are preserved. SCP-like remotes
 *  (`git@host:owner/repo.git`) are parsed structurally, never with a shell;
 *  an unparseable remote redacts to an `unknown` host rather than guessing. */
export function redactRemoteUrl(remote: string): RedactedRemote {
  const trimmed = remote.trim()
  // A URL first: `ssh://git@host:22/owner/repo` would read as scp-like, its port as the path.
  const scpLike = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? null
    : /^(?:[^@\s/]+@)?([^@\s:/\\]{2,}):(.+)$/.exec(trimmed)
  const pathOf = (path: string) => path.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '')
  let host: string
  let ownerPath: string
  let displayUrl: string
  if (scpLike) {
    host = hostOverSsh(scpLike[1] ?? '')
    ownerPath = pathOf(scpLike[2] ?? '')
    displayUrl = `${host}:${ownerPath}`
  } else {
    try {
      const parsed = new URL(trimmed)
      const ssh = parsed.protocol === 'ssh:' || parsed.protocol === 'git+ssh:'
      host = (ssh ? hostOverSsh(parsed.hostname) : parsed.host.toLowerCase()) || 'unknown'
      ownerPath = pathOf(parsed.pathname)
      displayUrl = `${parsed.protocol}//${host === 'unknown' ? '' : host}/${ownerPath}`
    } catch {
      host = 'unknown'
      ownerPath = ''
      displayUrl = ''
    }
  }
  // The provider is read from the host name alone: `https://gitlab.com:443/…` is GitLab too.
  const hostname = host.replace(/:\d+$/, '')
  const provider =
    hostname === 'github.com' || hostname.endsWith('.github.com')
      ? 'github'
      : hostname === 'gitlab.com' || hostname.endsWith('.gitlab.com')
        ? 'gitlab'
        : 'other'
  return { provider, host, ownerPath, displayUrl }
}

/** The strict `Repo` DTO for a registry record (remote redacted). */
export function toRepoDto(record: RepoRegistryRecord): Repo {
  const remote = record.remote !== undefined ? redactRemoteUrl(record.remote) : undefined
  return {
    id: record.id,
    scope: record.scope,
    kind: record.kind,
    lifecycle: record.lifecycle,
    canonicalRoot: record.canonicalRoot,
    ...(record.layout !== undefined ? { layout: record.layout } : {}),
    ...(record.gitCommonDirIdentity !== undefined
      ? { gitCommonDirIdentity: record.gitCommonDirIdentity }
      : {}),
    ...(remote !== undefined ? { remote } : {}),
    ...(record.defaultRef !== undefined ? { defaultRef: record.defaultRef } : {}),
    projectIds: [...record.projectIds],
    version: record.version,
  }
}
