/*
 * Organizations whose membership is open to anyone who signs up for something, not a team: every
 * Unreal Engine licensee who links GitHub joins EpicGames, so its private repositories list for
 * them through organization membership. Their repositories are hidden from the source control
 * sidebar by default, cloned or not; the viewer can reveal them from the bottom of the list.
 * The filter runs on the tree's inputs, so the tree itself never needs to know about them.
 */
import type { ScmProvider } from './types'

const OPEN_MEMBERSHIP_ORGANIZATIONS: ReadonlySet<string> = new Set(['github:epicgames'])

type RepositoryPath = Readonly<{ provider: ScmProvider | 'other'; nameWithOwner: string }>

/** The open-membership organization a repository lives in, as its path spells it. */
function openMembershipOrganization(remote: RepositoryPath): string | undefined {
  const organization = remote.nameWithOwner.trim().replace(/^\/+/, '').split('/')[0] ?? ''
  return OPEN_MEMBERSHIP_ORGANIZATIONS.has(`${remote.provider}:${organization}`.toLowerCase())
    ? organization
    : undefined
}

/** Whether a repository comes from an open-membership organization. */
export function isOpenMembershipRepository(remote: RepositoryPath): boolean {
  return openMembershipOrganization(remote) !== undefined
}

/** A remote's repository path from its display URL (`https://host/path` or `host:path`). */
function pathOf(displayUrl: string): string {
  const withoutScheme = displayUrl.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+\//i, '')
  const path = withoutScheme === displayUrl ? withoutScheme.replace(/^[^/:]+:/, '') : withoutScheme
  return path.replace(/\/+$/, '').replace(/\.git$/, '')
}

type ProjectInput = Readonly<{ repoIds: readonly string[] }>
type RepoInput = Readonly<{ id: string; provider: string; displayUrl: string }>
type RemoteInput = RepositoryPath
type CloneInput = Readonly<{
  remotes: readonly Readonly<{ provider?: ScmProvider | 'other'; ownerPath: string }>[]
}>

/** The repository a checkout on disk stands for when no listing claims it: its first GitHub or
 *  GitLab remote in config order (origin, as cloned, comes first). */
function standingRemoteOf(clone: CloneInput): RepositoryPath | undefined {
  const remote = clone.remotes.find(
    (candidate) => candidate.provider === 'github' || candidate.provider === 'gitlab'
  )
  return remote ? { provider: remote.provider!, nameWithOwner: remote.ownerPath } : undefined
}

export type OpenMembershipFilter<P, R, M, C = never> = Readonly<{
  projects: readonly P[]
  repos: readonly R[]
  remotes: readonly M[]
  /** Checkouts on disk; one whose origin is an open-membership repository is left out too. */
  clones: readonly C[]
  /** Organizations (first spelling seen) whose repositories were left out; sorted. */
  hiddenOrganizations: readonly string[]
  /** Open-membership repositories exist and were kept because the viewer asked. */
  shown: boolean
}>

/**
 * Leaves open-membership repositories out of the tree's inputs unless `show` is set. A project
 * bound only to such repositories leaves with them, so it is not miscounted as unregistered.
 */
export function filterOpenMembership<
  P extends ProjectInput,
  R extends RepoInput,
  M extends RemoteInput,
  C extends CloneInput = never,
>(
  projects: readonly P[],
  repos: readonly R[],
  remotes: readonly M[],
  show: boolean,
  clones: readonly C[] = []
): OpenMembershipFilter<P, R, M, C> {
  const organizations = new Map<string, string>()
  const note = (path: RepositoryPath): boolean => {
    const organization = openMembershipOrganization(path)
    if (organization === undefined) return false
    const key = `${path.provider}:${organization}`.toLowerCase()
    if (!organizations.has(key)) organizations.set(key, organization)
    return true
  }
  const hiddenRepoIds = new Set<string>()
  for (const repo of repos)
    if (
      (repo.provider === 'github' || repo.provider === 'gitlab') &&
      note({ provider: repo.provider, nameWithOwner: pathOf(repo.displayUrl) })
    )
      hiddenRepoIds.add(repo.id)
  const keptRemotes = remotes.filter((remote) => !note(remote))
  const keptClones = clones.filter((clone) => {
    const standing = standingRemoteOf(clone)
    return !(standing && note(standing))
  })
  if (show || organizations.size === 0)
    return {
      projects,
      repos,
      remotes,
      clones,
      hiddenOrganizations: [],
      shown: organizations.size > 0,
    }
  return {
    projects: projects.filter(
      (project) =>
        project.repoIds.length === 0 || project.repoIds.some((id) => !hiddenRepoIds.has(id))
    ),
    repos: repos.filter((repo) => !hiddenRepoIds.has(repo.id)),
    remotes: keptRemotes,
    clones: keptClones,
    hiddenOrganizations: [...organizations.values()].toSorted(),
    shown: false,
  }
}
