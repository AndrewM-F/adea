/*
 * The sidebar tree: GitHub and GitLab namespaces at the top level (a GitHub
 * organization or account; a GitLab group, or its subgroup when the
 * repository lives in one, so `adea-ai/ade/adea` and `adea-ai/ade/cortana`
 * share the `adea-ai/ade` group), each marked with its provider, and the
 * repositories that live there underneath: the Adea projects first, then the
 * account's other repositories: the ones already cloned on this device
 * (found on disk, not imported into ADEA yet) above the ones not cloned.
 * A repository counts as cloned when any remote of a registered checkout
 * or a checkout on disk names it, so a GitLab origin with a GitHub mirror
 * never lists the mirror as a second, uncloned repository.
 * Projects without a GitHub or GitLab repository are not source control
 * destinations and are left out; projects whose repository bindings have no
 * registry record (imported but never adopted) are counted separately so the
 * caller can say exactly why nothing is listed. Archived projects collapse
 * into one row at the bottom.
 */
import type { GitHubCheckRollupState } from '@adea-ai/types/dev-runtime'

import { remoteKey, type LocalClone } from './local-clones'
import { providerLabel, type ScmProvider } from './types'

export type ProjectFact = Readonly<{
  id: string
  name: string
  repoIds: readonly string[]
  archived: boolean
}>

export type RepoFact = Readonly<{
  id: string
  provider: 'github' | 'gitlab' | 'other'
  host: string
  ownerPath: string
  /** The display URL; its last segment names the repository. */
  displayUrl: string
  /** The checkout's folder on this device, when it has one. */
  canonicalRoot?: string
  /** The checkout was missing on disk at the runtime's last refresh. */
  unavailable?: boolean
}>

/** An account repository the provider lists that no Adea project binds. */
export type RemoteRepoFact = Readonly<{
  provider: ScmProvider
  host: string
  /** `owner/repo`, or `group/subgroup/repo` on GitLab. */
  nameWithOwner: string
  /** The provider archived it: it lists below its group's show-more line by default. */
  archived?: boolean
}>

export type TreeProject = Readonly<{
  /** Stable row key: one row per project repository. */
  key: string
  /**
   * A repository the account can reach that is not cloned into Adea yet: it
   * has no runtime record (its `repoId` is a `remote:` key and `projectId` is
   * empty), so it shows no pull requests or CI until it is cloned.
   */
  remote?: Readonly<{ nameWithOwner: string }>
  /**
   * A repository not imported into ADEA that is already cloned on this device, at `path`: it
   * lists with the cloned rows, and opening it adds that checkout instead of cloning again.
   */
  local?: Readonly<{ path: string }>
  projectId: string
  repoId: string
  owner: string
  name: string
  projectName: string
  host: string
  provider: ScmProvider
  archived: boolean
  openCount?: number
  /** The open count is a lower bound: more pages exist. */
  openCountMore: boolean
  ci?: GitHubCheckRollupState
}>

export type TreeOwner = Readonly<{
  key: string
  owner: string
  host: string
  provider: ScmProvider
  /** The provider's display name. */
  providerName: string
  isViewer: boolean
  projects: readonly TreeProject[]
}>

export type SourceControlTree = Readonly<{
  owners: readonly TreeOwner[]
  archived: readonly TreeProject[]
  /** Active projects whose every repository binding has no registry record. */
  unregistered: number
  /** Archived projects whose every repository binding has no registry
   *  record: stated separately so the notice stays honest about what auto-
   *  adoption skipped (archived projects are never auto-adopted). */
  unregisteredArchived: number
  /** Projects with no GitHub or GitLab repository among registered records. */
  skipped: number
}>

export type RepoStats = Readonly<{
  openCount?: number
  openCountMore?: boolean
  ci?: GitHubCheckRollupState
}>

export function repositoryName(displayUrl: string): string {
  const trimmed = displayUrl.replace(/\/+$/, '').replace(/\.git$/, '')
  const segment = trimmed.slice(trimmed.lastIndexOf('/') + 1).replace(/^.*:/, '')
  return segment.length > 0 ? segment : displayUrl
}

/** The namespace a repository lives in: its path without the repository. */
export function namespaceOf(path: string): string {
  const trimmed = path.replace(/\/+$/, '').replace(/\.git$/, '')
  const separator = trimmed.lastIndexOf('/')
  return separator > 0 ? trimmed.slice(0, separator) : trimmed
}

/** The id a not-yet-cloned repository goes by in selection and preferences. */
export function remoteRepoId(provider: ScmProvider, host: string, nameWithOwner: string): string {
  return `remote:${provider}:${host}/${nameWithOwner}`.toLowerCase()
}

/** A remote's repository path (`adea-ai/ade/adea`) from its display URL,
 *  which is `https://host/path` or the SCP-like `host:path`. */
export function repoPathOf(displayUrl: string): string {
  const withoutScheme = displayUrl.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+\//i, '')
  const path = withoutScheme === displayUrl ? withoutScheme.replace(/^[^/:]+:/, '') : withoutScheme
  return path.replace(/\/+$/, '').replace(/\.git$/, '')
}

export const isRemoteRepoId = (repoId: string): boolean => repoId.startsWith('remote:')

const groupKey = (provider: ScmProvider, host: string, namespace: string) =>
  `${provider}:${host}/${namespace}`.toLowerCase()

/** The most repositories one provider listing returns (`dev.<provider>.repositories` limit). */
export const REMOTE_LISTING_BOUND = 200

export function buildTree(
  projects: readonly ProjectFact[],
  repos: readonly RepoFact[],
  stats: ReadonlyMap<string, RepoStats>,
  /** The signed-in login on each provider. */
  viewers: Readonly<Partial<Record<ScmProvider, string>>>,
  /** The account repositories each provider lists; cloned ones are skipped. */
  remotes: readonly RemoteRepoFact[] = [],
  /** Checkouts found on this device, with every remote they configure. */
  localClones: readonly LocalClone[] = []
): SourceControlTree {
  const repoById = new Map(repos.map((repo) => [repo.id, repo]))
  const keyOf = (repo: RepoFact) => remoteKey(repo.host, repoPathOf(repo.displayUrl))
  // What counts as cloned: every registered checkout that is still on disk, by its origin and by
  // every other remote its folder configures (a mirror), so no repository lists twice.
  const live = repos.filter((repo) => !repo.unavailable)
  const registeredRoots = new Set(
    live.flatMap((repo) => (repo.canonicalRoot ? [repo.canonicalRoot.toLowerCase()] : []))
  )
  const cloned = new Set(live.map(keyOf))
  const registeredAnywhere = new Set(repos.map(keyOf))
  const onDisk: LocalClone[] = []
  for (const clone of localClones) {
    if (registeredRoots.has(clone.path.toLowerCase()))
      for (const remote of clone.remotes) cloned.add(remoteKey(remote.host, remote.ownerPath))
    else onDisk.push(clone)
  }
  const cloneByKey = new Map<string, LocalClone>()
  for (const clone of onDisk)
    for (const remote of clone.remotes) {
      const key = remoteKey(remote.host, remote.ownerPath)
      if (!cloned.has(key) && !cloneByKey.has(key)) cloneByKey.set(key, clone)
    }
  const owners = new Map<
    string,
    { owner: string; host: string; provider: ScmProvider; projects: TreeProject[] }
  >()
  const archived: TreeProject[] = []
  let unregistered = 0
  let unregisteredArchived = 0
  let skipped = 0
  for (const project of projects) {
    const bound = project.repoIds.map((id) => repoById.get(id))
    // A project the repo registry has no record for (import mints the
    // binding; adoption proves it) can never join a provider row — the
    // sidebar must say that, not imply the project has no remote. Archived
    // projects count separately: auto-adopt skips them entirely, so their
    // emptiness is expected and the notice should say so.
    if (bound.every((repo) => repo === undefined)) {
      if (project.archived) unregisteredArchived += 1
      else unregistered += 1
      continue
    }
    const hosted = bound.filter(
      (repo): repo is RepoFact & { provider: ScmProvider } =>
        repo !== undefined &&
        (repo.provider === 'github' || repo.provider === 'gitlab') &&
        // A checkout gone from disk (a deleted temporary folder) is dropped when a live
        // checkout or clone stands for the same repository.
        !(repo.unavailable && (cloned.has(keyOf(repo)) || cloneByKey.has(keyOf(repo))))
    )
    if (hosted.length === 0) {
      skipped += 1
      continue
    }
    for (const repo of hosted) {
      const name = repositoryName(repo.displayUrl)
      const stat = stats.get(repo.id)
      const row: TreeProject = {
        key: `${project.id}:${repo.id}`,
        projectId: project.id,
        repoId: repo.id,
        owner: repo.ownerPath,
        name,
        projectName: project.name,
        host: repo.host,
        provider: repo.provider,
        archived: project.archived,
        ...(stat?.openCount !== undefined ? { openCount: stat.openCount } : {}),
        openCountMore: stat?.openCountMore === true,
        ...(stat?.ci ? { ci: stat.ci } : {}),
      }
      if (project.archived) {
        archived.push(row)
        continue
      }
      // The group is the repository's path without its name: the registry's
      // owner path is the whole path (`adea-ai/ade/adea`), so read it from
      // the display URL, which always ends in the repository.
      const namespace = namespaceOf(repoPathOf(repo.displayUrl))
      const key = groupKey(repo.provider, repo.host, namespace)
      const group = owners.get(key) ?? {
        owner: namespace,
        host: repo.host,
        provider: repo.provider,
        projects: [],
      }
      group.projects.push(row)
      owners.set(key, group)
    }
  }
  // The account's other repositories join their namespace's group, after
  // the cloned ones; a repository any project binds is never listed twice,
  // and a checkout on disk stands for one listed repository only (its first
  // listed remote), so its mirror on the other provider is not listed again.
  const remoteRows = new Map<string, TreeProject[]>()
  const usedClones = new Set<LocalClone>()
  const addRemoteRow = (remote: RemoteRepoFact, clone: LocalClone | undefined) => {
    const path = remote.nameWithOwner
      .replace(/^\/+/, '')
      .replace(/\/+$/, '')
      .replace(/\.git$/, '')
    const namespace = namespaceOf(path)
    if (namespace === path) return
    const key = groupKey(remote.provider, remote.host, namespace)
    const repoId = remoteRepoId(remote.provider, remote.host, path)
    const rows = remoteRows.get(key) ?? []
    if (rows.some((row) => row.repoId === repoId)) return
    if (clone) usedClones.add(clone)
    rows.push({
      key: repoId,
      remote: { nameWithOwner: path },
      ...(clone ? { local: { path: clone.path } } : {}),
      projectId: '',
      repoId,
      owner: namespace,
      name: path.slice(namespace.length + 1),
      projectName: path,
      host: remote.host,
      provider: remote.provider,
      archived: remote.archived === true,
      openCountMore: false,
    })
    remoteRows.set(key, rows)
    if (!owners.has(key))
      owners.set(key, {
        owner: namespace,
        host: remote.host,
        provider: remote.provider,
        projects: [],
      })
  }
  const listed = new Set(remotes.map((remote) => remoteKey(remote.host, remote.nameWithOwner)))
  // The one listed repository each checkout stands for: its first listed remote in config
  // order (origin, as cloned, comes first), so a GitLab origin wins over its GitHub mirror.
  const standsFor = new Map<LocalClone, string>()
  for (const clone of onDisk) {
    const first = clone.remotes
      .map((remote) => remoteKey(remote.host, remote.ownerPath))
      .find((key) => listed.has(key))
    if (first) standsFor.set(clone, first)
  }
  // A repository moved on its provider (a GitLab project moved to another group, a GitHub repo
  // renamed or transferred) keeps its checkout's old remote. The checkout stands for the listed
  // repository of the same name on the same host when exactly one is listed and none of its
  // remotes is: it opens as that repository, never as a folder of a group that no longer exists.
  const listedByName = new Map<string, string[]>()
  for (const remote of remotes) {
    const key = remoteKey(remote.host, remote.nameWithOwner)
    const name = `${key.slice(0, key.indexOf('/'))}|${key.slice(key.lastIndexOf('/') + 1)}`
    listedByName.set(name, [...(listedByName.get(name) ?? []), key])
  }
  for (const clone of onDisk) {
    if (standsFor.has(clone)) continue
    const moved = clone.remotes
      .map((remote) => {
        const key = remoteKey(remote.host, remote.ownerPath)
        const matches =
          listedByName.get(
            `${key.slice(0, key.indexOf('/'))}|${key.slice(key.lastIndexOf('/') + 1)}`
          ) ?? []
        return matches.length === 1 ? matches[0] : undefined
      })
      .find((key) => key !== undefined && !cloned.has(key) && !cloneByKey.has(key))
    if (!moved) continue
    standsFor.set(clone, moved)
    cloneByKey.set(moved, clone)
  }
  for (const remote of remotes) {
    const key = remoteKey(remote.host, remote.nameWithOwner)
    if (cloned.has(key)) continue
    const clone = cloneByKey.get(key)
    // A registered checkout gone from disk still binds its repository unless a clone stands in.
    if (!clone && registeredAnywhere.has(key)) continue
    // The mirror of a checkout that already stands for another listed repository.
    if (clone && standsFor.get(clone) !== key) continue
    addRemoteRow(remote, clone)
  }
  // A checkout on disk the providers did not list (a provider not signed in, or past the
  // listing's bound) still lists, under its first GitHub or GitLab remote.
  // A provider whose whole listing arrived (fewer than its bound) lists every repository the
  // account can open there, archived ones included: a checkout whose remote it does not list is
  // stale (the project was deleted, moved where no name matches, or access was lost) and opening
  // it fails, so it is not listed.
  const listedPerHost = new Map<string, number>()
  for (const remote of remotes) {
    const host = remoteKey(remote.host, '').replace(/\/$/, '')
    listedPerHost.set(host, (listedPerHost.get(host) ?? 0) + 1)
  }
  const completeListing = (host: string) => {
    const count = listedPerHost.get(remoteKey(host, '').replace(/\/$/, ''))
    return count !== undefined && count < REMOTE_LISTING_BOUND
  }
  for (const clone of onDisk) {
    if (usedClones.has(clone)) continue
    const remote = clone.remotes.find(
      (candidate) =>
        (candidate.provider === 'github' || candidate.provider === 'gitlab') &&
        !cloned.has(remoteKey(candidate.host, candidate.ownerPath)) &&
        !listed.has(remoteKey(candidate.host, candidate.ownerPath)) &&
        !completeListing(candidate.host)
    )
    if (!remote || (remote.provider !== 'github' && remote.provider !== 'gitlab')) continue
    const fact: RemoteRepoFact = {
      provider: remote.provider,
      host: remote.host.toLowerCase().replace(/:\d+$/, ''),
      nameWithOwner: remote.ownerPath,
    }
    addRemoteRow(fact, clone)
  }
  const isViewer = (owner: string, provider: ScmProvider) => {
    const viewer = viewers[provider]
    return Boolean(viewer && owner.toLowerCase() === viewer.toLowerCase())
  }
  const ordered = [...owners.entries()]
    .map(([key, group]) => ({
      key,
      owner: group.owner,
      host: group.host,
      provider: group.provider,
      providerName: providerLabel[group.provider],
      isViewer: isViewer(group.owner, group.provider),
      projects: [
        ...group.projects.toSorted((a, b) => a.name.localeCompare(b.name)),
        ...(remoteRows.get(key) ?? []).toSorted(
          (a, b) =>
            Number(Boolean(b.local)) - Number(Boolean(a.local)) || a.name.localeCompare(b.name)
        ),
      ],
    }))
    // Groups with Adea projects first, then organizations alphabetically;
    // the viewer's own account last.
    .toSorted((a, b) => {
      const aCloned = a.projects.some((row) => !row.remote || row.local)
      const bCloned = b.projects.some((row) => !row.remote || row.local)
      if (aCloned !== bCloned) return aCloned ? -1 : 1
      if (a.isViewer !== b.isViewer) return a.isViewer ? 1 : -1
      return a.owner.localeCompare(b.owner)
    })
  return {
    owners: ordered,
    archived: archived.toSorted((a, b) => a.name.localeCompare(b.name)),
    unregistered,
    unregisteredArchived,
    skipped,
  }
}

/** Two-letter monogram for an owner: the design system has no logo files. */
export function monogram(name: string): string {
  const words = name.split(/[^A-Za-z0-9]+/).filter((word) => word.length > 0)
  if (words.length >= 2) return `${words[0]![0]}${words[1]![0]}`.toUpperCase()
  return name.slice(0, 2).toUpperCase()
}

/**
 * The empty-state notice for projects the registry does not list. Honest
 * about the auto-adopt contract: adoption runs when a project is added, so
 * an unlisted project means adoption failed, was skipped (the runtime was
 * unavailable), or its record was removed — and archived projects are
 * always stated separately, because auto-adopt skips them entirely.
 */
export function unregisteredNotice(unregistered: number, unregisteredArchived: number): string {
  const sentences: string[] = []
  if (unregistered === 1)
    sentences.push(
      '1 project is hidden: its repository isn’t registered. Fix it in Dev › Repositories.'
    )
  else if (unregistered > 1)
    sentences.push(
      `${unregistered} projects are hidden: their repositories aren’t registered. Fix them in Dev › Repositories.`
    )
  if (unregisteredArchived === 1) sentences.push('1 archived project too.')
  else if (unregisteredArchived > 1)
    sentences.push(`${unregisteredArchived} archived projects too.`)
  return sentences.join(' ')
}
