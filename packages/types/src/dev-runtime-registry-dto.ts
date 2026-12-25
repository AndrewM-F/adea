import type {
  CredentialRef,
  FilesystemBrowseResult,
  HarnessAccountProfile,
  NewProjectResult,
  Project,
  Repo,
  RepoInspection,
  RootBookmark,
  Worktree,
  WorkspaceConnections,
} from './dev-runtime'
import {
  decodeScope,
  exactKeys,
  fail,
  gitShaPattern,
  integerValue,
  literal,
  record,
  sha256Pattern,
  stringValue,
  timestamp,
  uuidPattern,
} from './dev-runtime-validation-internal'
import { EXECUTION_MODES } from './execution-mode'

/** Every worktree lifecycle state (spec "State machines › Worktree"). */
export const worktreeLifecycles = [
  'discovered',
  'authorizing',
  'creating',
  'bootstrapping',
  'ready',
  'archived',
  'merging',
  'conflicted',
  'cleanup_planned',
  'quiescing',
  'teardown',
  'quarantined',
  'unregistered',
  'deleting',
  'branch_cleanup',
  'cleaned',
  'blocked',
  'partial',
  'recovery_required',
  'failed',
] as const

/** A ref read from a repository. Git limits each part of a name to 255 bytes, not the whole. */
const REF_MAX = 1024

function stringArray(value: unknown, path: string, maxLength: number): readonly unknown[] {
  if (!Array.isArray(value)) fail(path, 'expected array')
  if (value.length > maxLength) fail(path, `array exceeds ${maxLength}`)
  value.forEach((entry, index) => stringValue(entry, `${path}[${index}]`))
  return value
}

/** The harness families a workspace may bind an account profile for. */
export const harnessAccountFamilies = ['claude-code', 'codex', 'opencode', 'pi'] as const

/** Bare git hosting / provider host: lowercase labels, optional port. */
const connectionHostPattern = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?(?::\d{1,5})?$/

const MAX_GIT_HOSTING_BINDINGS = 64
const MAX_HARNESS_BINDINGS = harnessAccountFamilies.length
/** Every discovered family is listed, not only the ones that take an account. */
const MAX_AVAILABLE_HARNESSES = 64
const HARNESS_FAMILY_ID = /^[a-z0-9][a-z0-9-]{0,63}$/

function connectionHost(value: unknown, path: string): string {
  const host = stringValue(value, path, 1, 253)
  if (!connectionHostPattern.test(host)) fail(path, 'expected a bare lowercase host')
  return host
}

function uuidValue(value: unknown, path: string): string {
  const id = stringValue(value, path)
  if (!uuidPattern.test(id)) fail(path, 'expected lowercase UUID')
  return id
}

/** Strict registry DTO validators shared by the full server contract and lazy client views. */
export function decodeRegistryDto(name: string, value: unknown, path: string): unknown {
  if (name === 'FileIdentity') {
    const item = record(value, path)
    exactKeys(item, ['mtimeNs', 'size'], ['device', 'inode', 'birthtimeNs', 'contentSha256'], path)
    for (const key of ['mtimeNs', 'size', 'device', 'inode', 'birthtimeNs'] as const)
      if (item[key] !== undefined) stringValue(item[key], `${path}.${key}`)
    if (
      item.contentSha256 !== undefined &&
      !sha256Pattern.test(stringValue(item.contentSha256, `${path}.contentSha256`))
    )
      fail(`${path}.contentSha256`, 'expected sha256')
    return value
  }
  if (name === 'RootBookmark') {
    const item = record(value, path)
    exactKeys(
      item,
      [
        'id',
        'scope',
        'label',
        'kind',
        'canonicalRoot',
        'rootIdentity',
        'state',
        'generation',
        'version',
      ],
      [],
      path
    )
    if (!uuidPattern.test(stringValue(item.id, `${path}.id`)))
      fail(`${path}.id`, 'expected lowercase UUID')
    decodeScope(item.scope, `${path}.scope`)
    stringValue(item.label, `${path}.label`, 1, 128)
    literal(item.kind, ['directory', 'repository'], `${path}.kind`)
    const canonicalRoot = stringValue(item.canonicalRoot, `${path}.canonicalRoot`, 1, 4096)
    if (canonicalRoot.includes('\0')) fail(`${path}.canonicalRoot`, 'expected path without NUL')
    decodeRegistryDto('FileIdentity', item.rootIdentity, `${path}.rootIdentity`)
    literal(item.state, ['active', 'stale', 'revoked'], `${path}.state`)
    integerValue(item.generation, `${path}.generation`, 0)
    integerValue(item.version, `${path}.version`, 1)
    return value
  }
  if (name === 'CredentialRef') {
    const item = record(value, path)
    exactKeys(item, ['id', 'scope', 'label', 'host', 'kind', 'state', 'version'], [], path)
    if (!uuidPattern.test(stringValue(item.id, `${path}.id`)))
      fail(`${path}.id`, 'expected lowercase UUID')
    decodeScope(item.scope, `${path}.scope`)
    stringValue(item.label, `${path}.label`, 1, 128)
    stringValue(item.host, `${path}.host`, 1, 253)
    literal(item.kind, ['git_https', 'github_token', 'ssh_key', 'other'], `${path}.kind`)
    literal(item.state, ['ready', 'expired', 'revoked', 'unknown'], `${path}.state`)
    integerValue(item.version, `${path}.version`, 1)
    return value
  }
  if (name === 'Project') {
    const item = record(value, path)
    exactKeys(
      item,
      ['id', 'scope', 'repoIds', 'lifecycle', 'version'],
      [
        'repos',
        'preferredRuntimeNodeId',
        'defaultBaseRef',
        'bootstrapWorkflowId',
        'defaultHarnessId',
        'executionMode',
      ],
      path
    )
    if (!uuidPattern.test(stringValue(item.id, `${path}.id`)))
      fail(`${path}.id`, 'expected lowercase UUID')
    decodeScope(item.scope, `${path}.scope`)
    stringArray(item.repoIds, `${path}.repoIds`, 128)
    if (item.repos !== undefined) {
      if (!Array.isArray(item.repos)) fail(`${path}.repos`, 'expected array')
      if ((item.repos as unknown[]).length > 128) fail(`${path}.repos`, 'array exceeds 128')
      ;(item.repos as unknown[]).forEach((entry, index) =>
        decodeRegistryDto('ProjectRepoBinding', entry, `${path}.repos[${index}]`)
      )
    }
    if (item.preferredRuntimeNodeId !== undefined)
      stringValue(item.preferredRuntimeNodeId, `${path}.preferredRuntimeNodeId`, 1, 256)
    if (item.defaultBaseRef !== undefined)
      stringValue(item.defaultBaseRef, `${path}.defaultBaseRef`, 1, 256)
    if (item.bootstrapWorkflowId !== undefined)
      stringValue(item.bootstrapWorkflowId, `${path}.bootstrapWorkflowId`, 1, 256)
    if (item.defaultHarnessId !== undefined)
      stringValue(item.defaultHarnessId, `${path}.defaultHarnessId`, 1, 256)
    if (item.executionMode !== undefined)
      literal(item.executionMode, EXECUTION_MODES, `${path}.executionMode`)
    literal(
      item.lifecycle,
      ['importing', 'cloning', 'scanning', 'ready', 'archived', 'failed'],
      `${path}.lifecycle`
    )
    integerValue(item.version, `${path}.version`, 1)
    return value
  }
  if (name === 'ProjectRepoBinding') {
    const item = record(value, path)
    // A managed bare clone carries `layout` and no bookmark; every other
    // binding names exactly the bookmark that proves it.
    const managed = item.layout !== undefined
    exactKeys(
      item,
      managed
        ? ['repoId', 'canonicalRoot', 'layout']
        : ['repoId', 'rootBookmarkId', 'canonicalRoot'],
      [],
      path
    )
    if (!uuidPattern.test(stringValue(item.repoId, `${path}.repoId`)))
      fail(`${path}.repoId`, 'expected lowercase UUID')
    if (managed) literal(item.layout, ['bare_managed'], `${path}.layout`)
    else if (!uuidPattern.test(stringValue(item.rootBookmarkId, `${path}.rootBookmarkId`)))
      fail(`${path}.rootBookmarkId`, 'expected lowercase UUID')
    stringValue(item.canonicalRoot, `${path}.canonicalRoot`, 1, 4096)
    return value
  }
  if (name === 'RedactedRemote') {
    const item = record(value, path)
    exactKeys(item, ['provider', 'host', 'ownerPath', 'displayUrl'], [], path)
    literal(item.provider, ['github', 'gitlab', 'other'], `${path}.provider`)
    stringValue(item.host, `${path}.host`, 1, 253)
    stringValue(item.ownerPath, `${path}.ownerPath`, 0, 1024)
    stringValue(item.displayUrl, `${path}.displayUrl`, 0, 2048)
    return value
  }
  if (name === 'Repo') {
    const item = record(value, path)
    exactKeys(
      item,
      ['id', 'scope', 'kind', 'lifecycle', 'canonicalRoot', 'projectIds', 'version'],
      ['layout', 'gitCommonDirIdentity', 'remote', 'defaultRef'],
      path
    )
    if (!uuidPattern.test(stringValue(item.id, `${path}.id`)))
      fail(`${path}.id`, 'expected lowercase UUID')
    decodeScope(item.scope, `${path}.scope`)
    literal(item.kind, ['git', 'folder'], `${path}.kind`)
    if (item.layout !== undefined) {
      literal(item.layout, ['bare_managed'], `${path}.layout`)
      if (item.kind !== 'git') fail(`${path}.layout`, 'a managed bare clone is a git repository')
    }
    literal(
      item.lifecycle,
      ['authorizing', 'ready', 'unavailable', 'stale', 'refreshing'],
      `${path}.lifecycle`
    )
    const canonicalRoot = stringValue(item.canonicalRoot, `${path}.canonicalRoot`, 1, 4096)
    if (canonicalRoot.includes('\0')) fail(`${path}.canonicalRoot`, 'expected path without NUL')
    if (item.gitCommonDirIdentity !== undefined)
      decodeRegistryDto('FileIdentity', item.gitCommonDirIdentity, `${path}.gitCommonDirIdentity`)
    if (item.remote !== undefined)
      decodeRegistryDto('RedactedRemote', item.remote, `${path}.remote`)
    if (item.defaultRef !== undefined)
      stringValue(item.defaultRef, `${path}.defaultRef`, 1, REF_MAX)
    stringArray(item.projectIds, `${path}.projectIds`, 128)
    integerValue(item.version, `${path}.version`, 1)
    return value
  }
  if (name === 'RepoInspection') {
    const item = record(value, path)
    exactKeys(
      item,
      ['repo', 'rootIdentity', 'dirty', 'observedAt'],
      ['headRef', 'headSha', 'insideGitRoot'],
      path
    )
    decodeRegistryDto('Repo', item.repo, `${path}.repo`)
    decodeRegistryDto('FileIdentity', item.rootIdentity, `${path}.rootIdentity`)
    if (item.headRef !== undefined) stringValue(item.headRef, `${path}.headRef`, 1, REF_MAX)
    if (item.headSha !== undefined) {
      if (!gitShaPattern.test(stringValue(item.headSha, `${path}.headSha`)))
        fail(`${path}.headSha`, 'expected git sha')
    }
    if (typeof item.dirty !== 'boolean') fail(`${path}.dirty`, 'expected boolean')
    if (item.insideGitRoot !== undefined) {
      if (stringValue(item.insideGitRoot, `${path}.insideGitRoot`, 1, 4096).includes('\0'))
        fail(`${path}.insideGitRoot`, 'expected path without NUL')
    }
    timestamp(item.observedAt, `${path}.observedAt`)
    return value
  }
  if (name === 'Worktree') {
    const item = record(value, path)
    exactKeys(
      item,
      [
        'id',
        'scope',
        'kind',
        'repoId',
        'projectId',
        'canonicalRoot',
        'rootIdentity',
        'provenance',
        'lifecycle',
        'bootstrap',
        'archived',
        'generation',
        'version',
      ],
      ['branchRef', 'title', 'taskId', 'baseRef', 'baseSha', 'headRef', 'headSha'],
      path
    )
    for (const key of ['id', 'repoId', 'projectId'] as const)
      if (!uuidPattern.test(stringValue(item[key], `${path}.${key}`)))
        fail(`${path}.${key}`, 'expected lowercase UUID')
    decodeScope(item.scope, `${path}.scope`)
    literal(item.kind, ['primary', 'managed', 'external'], `${path}.kind`)
    const canonicalRoot = stringValue(item.canonicalRoot, `${path}.canonicalRoot`, 1, 4096)
    if (canonicalRoot.includes('\0')) fail(`${path}.canonicalRoot`, 'expected path without NUL')
    decodeRegistryDto('FileIdentity', item.rootIdentity, `${path}.rootIdentity`)
    literal(item.provenance, ['adea', 'external'], `${path}.provenance`)
    for (const key of ['branchRef', 'baseRef', 'headRef'] as const)
      if (item[key] !== undefined) stringValue(item[key], `${path}.${key}`, 1, REF_MAX)
    if (item.title !== undefined) stringValue(item.title, `${path}.title`, 1, 120)
    if (item.taskId !== undefined) stringValue(item.taskId, `${path}.taskId`, 1, 256)
    for (const key of ['baseSha', 'headSha'] as const)
      if (item[key] !== undefined && !gitShaPattern.test(stringValue(item[key], `${path}.${key}`)))
        fail(`${path}.${key}`, 'expected git sha')
    literal(item.lifecycle, worktreeLifecycles, `${path}.lifecycle`)
    literal(
      item.bootstrap,
      ['not_started', 'running', 'completed', 'failed', 'cancelled'],
      `${path}.bootstrap`
    )
    if (typeof item.archived !== 'boolean') fail(`${path}.archived`, 'expected boolean')
    integerValue(item.generation, `${path}.generation`, 1)
    integerValue(item.version, `${path}.version`, 1)
    return value
  }
  if (name === 'WorktreeDiffSummary') {
    const item = record(value, path)
    exactKeys(item, ['worktreeId', 'added', 'removed', 'filesChanged'], [], path)
    if (!uuidPattern.test(stringValue(item.worktreeId, `${path}.worktreeId`)))
      fail(`${path}.worktreeId`, 'expected lowercase UUID')
    integerValue(item.added, `${path}.added`, 0)
    integerValue(item.removed, `${path}.removed`, 0)
    integerValue(item.filesChanged, `${path}.filesChanged`, 0)
    return value
  }
  if (name === 'WorktreePrepareResult') {
    const item = record(value, path)
    exactKeys(item, ['repoId', 'scheduled'], [], path)
    stringValue(item.repoId, `${path}.repoId`, 1, 256)
    if (typeof item.scheduled !== 'boolean') fail(`${path}.scheduled`, 'expected boolean')
    return value
  }
  if (name === 'WorkspaceConnections') {
    const item = record(value, path)
    exactKeys(
      item,
      ['scope', 'gitHosting', 'harnessAccounts', 'version', 'availableHarnesses'],
      [],
      path
    )
    decodeScope(item.scope, `${path}.scope`)
    if (!Array.isArray(item.gitHosting)) fail(`${path}.gitHosting`, 'expected array')
    if (item.gitHosting.length > MAX_GIT_HOSTING_BINDINGS)
      fail(`${path}.gitHosting`, `array exceeds ${MAX_GIT_HOSTING_BINDINGS}`)
    const hosts = new Set<string>()
    item.gitHosting.forEach((entry, index) => {
      const at = `${path}.gitHosting[${index}]`
      const binding = record(entry, at)
      exactKeys(binding, ['host', 'credentialRefId'], [], at)
      const host = connectionHost(binding.host, `${at}.host`)
      if (hosts.has(host)) fail(`${at}.host`, 'duplicate host binding')
      hosts.add(host)
      uuidValue(binding.credentialRefId, `${at}.credentialRefId`)
    })
    if (!Array.isArray(item.harnessAccounts)) fail(`${path}.harnessAccounts`, 'expected array')
    if (item.harnessAccounts.length > MAX_HARNESS_BINDINGS)
      fail(`${path}.harnessAccounts`, `array exceeds ${MAX_HARNESS_BINDINGS}`)
    const families = new Set<unknown>()
    item.harnessAccounts.forEach((entry, index) => {
      const at = `${path}.harnessAccounts[${index}]`
      const binding = record(entry, at)
      exactKeys(binding, ['harnessId', 'profileId'], [], at)
      literal(binding.harnessId, harnessAccountFamilies, `${at}.harnessId`)
      if (families.has(binding.harnessId)) fail(`${at}.harnessId`, 'duplicate harness binding')
      families.add(binding.harnessId)
      uuidValue(binding.profileId, `${at}.profileId`)
    })
    integerValue(item.version, `${path}.version`, 0)
    if (!Array.isArray(item.availableHarnesses))
      fail(`${path}.availableHarnesses`, 'expected array')
    if (item.availableHarnesses.length > MAX_AVAILABLE_HARNESSES)
      fail(`${path}.availableHarnesses`, `array exceeds ${MAX_AVAILABLE_HARNESSES}`)
    item.availableHarnesses.forEach((entry, index) => {
      const at = `${path}.availableHarnesses[${index}]`
      const harness = record(entry, at)
      exactKeys(
        harness,
        ['harnessId', 'displayName', 'accountHosts', 'auth'],
        ['version', 'latestVersion', 'update'],
        at
      )
      if (!HARNESS_FAMILY_ID.test(stringValue(harness.harnessId, `${at}.harnessId`, 1, 64)))
        fail(`${at}.harnessId`, 'expected a harness family id')
      if (harness.version !== undefined) stringValue(harness.version, `${at}.version`, 1, 64)
      if (harness.latestVersion !== undefined)
        stringValue(harness.latestVersion, `${at}.latestVersion`, 1, 64)
      if (harness.update !== undefined) {
        const update = record(harness.update, `${at}.update`)
        exactKeys(update, ['manager', 'command'], [], `${at}.update`)
        literal(
          update.manager,
          ['bun', 'npm', 'pnpm', 'yarn', 'brew', 'mise', 'volta', 'pacman', 'self'],
          `${at}.update.manager`
        )
        stringValue(update.command, `${at}.update.command`, 1, 256)
      }
      literal(harness.auth, ['ready', 'required', 'expired', 'unknown'], `${at}.auth`)
      stringValue(harness.displayName, `${at}.displayName`, 1, 128)
      if (!Array.isArray(harness.accountHosts)) fail(`${at}.accountHosts`, 'expected array')
      if (harness.accountHosts.length > 8) fail(`${at}.accountHosts`, 'array exceeds 8')
      harness.accountHosts.forEach((host, hostIndex) =>
        connectionHost(host, `${at}.accountHosts[${hostIndex}]`)
      )
    })
    return value
  }
  if (name === 'HarnessAccountProfile') {
    const item = record(value, path)
    exactKeys(item, ['id', 'harnessId', 'label', 'credentialRefId', 'version'], [], path)
    uuidValue(item.id, `${path}.id`)
    literal(item.harnessId, harnessAccountFamilies, `${path}.harnessId`)
    stringValue(item.label, `${path}.label`, 1, 80)
    uuidValue(item.credentialRefId, `${path}.credentialRefId`)
    integerValue(item.version, `${path}.version`, 1)
    return value
  }
  fail(path, `unsupported registry DTO ${name}`)
}

/** Strict decoder for the M10-minted authorized-root grant DTO. */
export function decodeRootBookmark(value: unknown): RootBookmark {
  decodeRegistryDto('RootBookmark', value, 'rootBookmark')
  return value as RootBookmark
}

/** Strict decoder for a `dev.project.browse` reply: directory names under one path. */
export function decodeFilesystemBrowseResult(
  value: unknown,
  path = 'reply.value'
): FilesystemBrowseResult {
  const item = record(value, path)
  exactKeys(item, ['parentPath', 'entries'], [], path)
  stringValue(item.parentPath, `${path}.parentPath`, 1, 4096)
  if (!Array.isArray(item.entries)) fail(`${path}.entries`, 'expected array')
  const entries = item.entries as unknown[]
  if (entries.length > 1000) fail(`${path}.entries`, 'expected at most 1000 entries')
  entries.forEach((raw, index) => {
    const entry = record(raw, `${path}.entries[${index}]`)
    exactKeys(entry, ['name', 'fullPath'], ['remotes'], `${path}.entries[${index}]`)
    stringValue(entry.name, `${path}.entries[${index}].name`, 1, 1024)
    stringValue(entry.fullPath, `${path}.entries[${index}].fullPath`, 1, 4096)
    if (entry.remotes !== undefined) {
      if (!Array.isArray(entry.remotes)) fail(`${path}.entries[${index}].remotes`, 'expected array')
      const remotes = entry.remotes as unknown[]
      if (remotes.length > 32)
        fail(`${path}.entries[${index}].remotes`, 'expected at most 32 remotes')
      remotes.forEach((remote, at) =>
        decodeRegistryDto('RedactedRemote', remote, `${path}.entries[${index}].remotes[${at}]`)
      )
    }
  })
  return value as FilesystemBrowseResult
}

/** Strict decoder for the vault-held credential reference DTO (never a secret). */
export function decodeCredentialRef(value: unknown): CredentialRef {
  decodeRegistryDto('CredentialRef', value, 'credentialRef')
  return value as CredentialRef
}

/** Strict decoder for the registry Project record (#398). */
export function decodeProject(value: unknown): Project {
  decodeRegistryDto('Project', value, 'project')
  return value as Project
}

/** Strict decoder for a `dev.project.createNew` reply: the bound project and its new folder. */
export function decodeNewProjectResult(value: unknown, path = 'reply.value'): NewProjectResult {
  const item = record(value, path)
  exactKeys(item, ['project', 'workspaceRoot'], ['commitError'], path)
  decodeRegistryDto('Project', item.project, `${path}.project`)
  stringValue(item.workspaceRoot, `${path}.workspaceRoot`, 1, 4096)
  if (item.commitError !== undefined) stringValue(item.commitError, `${path}.commitError`, 1, 4096)
  return value as NewProjectResult
}

/** Strict decoder for the repository registry record (#398). */
export function decodeRepo(value: unknown): Repo {
  decodeRegistryDto('Repo', value, 'repo')
  return value as Repo
}

/** Strict decoder for the `dev.repo.inspect` reply (#398). */
export function decodeRepoInspection(value: unknown): RepoInspection {
  decodeRegistryDto('RepoInspection', value, 'repoInspection')
  return value as RepoInspection
}

/** Strict decoder for one worktree record DTO (ADR 0011). */
export function decodeWorktree(value: unknown): Worktree {
  decodeRegistryDto('Worktree', value, 'worktree')
  return value as Worktree
}

/** Strict decoder for a workspace's connection bindings (ADR 0012). */
export function decodeWorkspaceConnections(value: unknown): WorkspaceConnections {
  decodeRegistryDto('WorkspaceConnections', value, 'workspaceConnections')
  return value as WorkspaceConnections
}

/** Strict decoder for a reusable harness account profile (never a secret). */
export function decodeHarnessAccountProfile(value: unknown): HarnessAccountProfile {
  decodeRegistryDto('HarnessAccountProfile', value, 'harnessAccountProfile')
  return value as HarnessAccountProfile
}
