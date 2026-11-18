/*
 * The sidebar tree: GitHub and GitLab namespaces at the top level (a GitHub
 * organization or account; a GitLab group, or its subgroup when the
 * repository lives in one, so `adea-ai/ade/adea` and `adea-ai/ade/cortana`
 * share the `adea-ai/ade` group), each marked with its provider, and the
 * repositories that live there underneath: the Adea projects first, then the
 * account's other repositories (listed by the provider, not cloned yet).
 * Projects without a GitHub or GitLab repository are not source control
 * destinations and are left out; projects whose repository bindings have no
 * registry record (imported but never adopted) are counted separately so the
 * caller can say exactly why nothing is listed. Archived projects collapse
 * into one row at the bottom.
 */
import type { GitHubCheckRollupState } from '@adea-ai/types/dev-runtime'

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
}>

/** An account repository the provider lists that no Adea project binds. */
export type RemoteRepoFact = Readonly<{
  provider: ScmProvider
  host: string
  /** `owner/repo`, or `group/subgroup/repo` on GitLab. */
  nameWithOwner: string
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

/**
 * Organizations whose membership is open to anyone who signs up for something, not a team: every
 * Unreal Engine licensee who links GitHub joins EpicGames, so its private repositories list for
 * them through organization membership. Their repositories never show, cloned or not, for anyone.
 */
const OPEN_MEMBERSHIP_ORGANIZATIONS: ReadonlySet<string> = new Set(['github:epicgames'])

/** Whether a repository comes from an open-membership organization. */
export function isOpenMembershipRepository(
  remote: Pick<RemoteRepoFact, 'provider' | 'nameWithOwner'>
): boolean {
  const organization = remote.nameWithOwner.replace(/^\/+/, '').split('/')[0] ?? ''
  return OPEN_MEMBERSHIP_ORGANIZATIONS.has(`${remote.provider}:${organization}`.toLowerCase())
}

export function buildTree(
  projects: readonly ProjectFact[],
  repos: readonly RepoFact[],
  stats: ReadonlyMap<string, RepoStats>,
  /** The signed-in login on each provider. */
  viewers: Readonly<Partial<Record<ScmProvider, string>>>,
  /** The account repositories each provider lists; cloned ones are skipped. */
  remotes: readonly RemoteRepoFact[] = []
): SourceControlTree {
  const repoById = new Map(repos.map((repo) => [repo.id, repo]))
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
        repo !== undefined && (repo.provider === 'github' || repo.provider === 'gitlab')
    )
    if (hosted.length === 0) {
      skipped += 1
      continue
    }
    for (const repo of hosted) {
      if (
        isOpenMembershipRepository({
          provider: repo.provider,
          nameWithOwner: repoPathOf(repo.displayUrl),
        })
      )
        continue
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
  // the cloned ones; a repository any project binds is never listed twice.
  const cloned = new Set(
    repos.map((repo) =>
      `${repo.provider}:${repo.host}/${repoPathOf(repo.displayUrl)}`.toLowerCase()
    )
  )
  const remoteRows = new Map<string, TreeProject[]>()
  for (const remote of remotes) {
    if (isOpenMembershipRepository(remote)) continue
    const path = remote.nameWithOwner.replace(/\/+$/, '')
    if (cloned.has(`${remote.provider}:${remote.host}/${path}`.toLowerCase())) continue
    const namespace = namespaceOf(path)
    if (namespace === path) continue
    const key = groupKey(remote.provider, remote.host, namespace)
    const repoId = remoteRepoId(remote.provider, remote.host, path)
    const rows = remoteRows.get(key) ?? []
    if (rows.some((row) => row.repoId === repoId)) continue
    rows.push({
      key: repoId,
      remote: { nameWithOwner: path },
      projectId: '',
      repoId,
      owner: namespace,
      name: path.slice(namespace.length + 1),
      projectName: path,
      host: remote.host,
      provider: remote.provider,
      archived: false,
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
        ...(remoteRows.get(key) ?? []).toSorted((a, b) => a.name.localeCompare(b.name)),
      ],
    }))
    // Groups with Adea projects first, then organizations alphabetically;
    // the viewer's own account last.
    .toSorted((a, b) => {
      const aCloned = a.projects.some((row) => !row.remote)
      const bCloned = b.projects.some((row) => !row.remote)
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
