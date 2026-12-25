/*
 * The project picker's pure model: the project name a picked repository
 * implies, the search over authorized folders, and the redacted remote a
 * pasted Git URL becomes.
 *
 * The picker's shape (one searchable menu of sources — New project, Local
 * folder, a hosted repository, a Git URL — whose pick names the project) is
 * adapted from T3 Code's add-project command palette
 * (https://github.com/pingdotgg/t3code, apps/web/src/components/CommandPalette.tsx
 * and CommandPaletteAddProject.tsx), MIT License, Copyright (c) 2026 T3 Tools Inc.
 * Rewritten for Solid and Adea's Dev Runtime authority boundary: no code here
 * lists or touches the host filesystem.
 *
 * Pure model: no Solid, no I/O.
 */
import type { ScanBookmarkRow } from './scan-preview-model'

/** The longest project name the workspace service stores. */
const PROJECT_NAME_MAX_LENGTH = 80

/** Whether an import refusal is the runtime saying another project already holds this folder. */
export function isRootAlreadyBound(failure: Readonly<{ code?: string; message: string }>): boolean {
  return (
    failure.code === 'identity_mismatch' &&
    /already bound to this authorized root/i.test(failure.message)
  )
}

/** Trim a candidate name to what the workspace service accepts. */
export function clampProjectName(name: string): string {
  const trimmed = name.trim()
  return trimmed.length > PROJECT_NAME_MAX_LENGTH
    ? trimmed.slice(0, PROJECT_NAME_MAX_LENGTH).trimEnd()
    : trimmed
}

/** The repository part of `owner/name`, without a `.git` suffix. */
export function projectNameFromRepository(nameWithOwner: string): string {
  const name = nameWithOwner.slice(nameWithOwner.lastIndexOf('/') + 1)
  return clampProjectName(name.replace(/\.git$/i, ''))
}

/**
 * Authorized folders that match the query by label or path, best match first:
 * a label that starts with the query, then a label that contains it, then a
 * path that contains it. An empty query keeps the runtime's order.
 */
export function filterFolders(
  folders: readonly ScanBookmarkRow[],
  query: string
): ScanBookmarkRow[] {
  const needle = query.trim().toLowerCase()
  if (needle === '') return [...folders]
  const rank = (folder: ScanBookmarkRow): number => {
    const label = folder.label.toLowerCase()
    if (label.startsWith(needle)) return 0
    if (label.includes(needle)) return 1
    if (folder.canonicalRoot.toLowerCase().includes(needle)) return 2
    return -1
  }
  return folders
    .map((folder, index) => ({ folder, index, rank: rank(folder) }))
    .filter((entry) => entry.rank >= 0)
    .toSorted((left, right) => left.rank - right.rank || left.index - right.index)
    .map((entry) => entry.folder)
}

/** The redacted remote a `dev.project.clone` body carries; never a raw URL. */
export type PickerRemote = Readonly<{
  provider: 'github' | 'gitlab' | 'other'
  host: string
  ownerPath: string
  repository: string
}>

const KNOWN_PROVIDERS: Readonly<Record<string, 'github' | 'gitlab'>> = {
  'github.com': 'github',
  'gitlab.com': 'gitlab',
}

/**
 * Split a pasted Git URL into the redacted parts the runtime rebuilds the
 * clone URL from. Accepts `https://host/owner/repo(.git)`,
 * `ssh://[user@]host/owner/repo(.git)` and scp-like `user@host:owner/repo(.git)`.
 * GitHub and GitLab remotes rebuild host-side as https; any other host keeps
 * its transport in `host`. A URL with credentials, a query, or no owner part
 * is refused (undefined): the runtime would refuse it too.
 */
export function parseGitRemote(input: string): PickerRemote | undefined {
  const value = input.trim()
  if (value === '' || /\s/.test(value) || value.startsWith('-')) return undefined
  let scheme: 'https' | 'ssh'
  let user = ''
  let host: string
  let path: string
  const scp = /^([A-Za-z0-9._-]+)@([A-Za-z0-9.-]+):(?!\/\/)(.+)$/.exec(value)
  if (scp) {
    scheme = 'ssh'
    user = scp[1]!
    host = scp[2]!
    path = scp[3]!
  } else {
    let url: URL
    try {
      url = new URL(value)
    } catch {
      return undefined
    }
    if (url.protocol !== 'https:' && url.protocol !== 'ssh:') return undefined
    if (url.password !== '' || url.search !== '' || url.hash !== '') return undefined
    // An https user-info part is a token; credentials never travel in the URL.
    if (url.protocol === 'https:' && url.username !== '') return undefined
    scheme = url.protocol === 'https:' ? 'https' : 'ssh'
    user = url.username
    host = url.port ? `${url.hostname}:${url.port}` : url.hostname
    path = url.pathname
  }
  let segments = path.split('/').filter(Boolean)
  // The address of a page in the repository (a branch, a file, its issues) names the repository:
  // GitHub's is always owner/repo, and GitLab puts its pages after `/-/`.
  if (host.toLowerCase() === 'github.com') segments = segments.slice(0, 2)
  else if (segments.includes('-')) segments = segments.slice(0, segments.indexOf('-'))
  if (segments.length < 2 || host === '') return undefined
  const repositoryWithSuffix = segments.at(-1)!
  const ownerPath = segments.slice(0, -1).join('/')
  const provider = KNOWN_PROVIDERS[host.toLowerCase()]
  if (provider)
    return {
      provider,
      host: host.toLowerCase(),
      ownerPath,
      repository: repositoryWithSuffix.replace(/\.git$/i, ''),
    }
  return {
    provider: 'other',
    host: `${scheme}://${user ? `${user}@` : ''}${host}`,
    ownerPath,
    repository: repositoryWithSuffix,
  }
}

/** The project name a parsed remote implies. */
export function projectNameFromRemote(remote: PickerRemote): string {
  return projectNameFromRepository(remote.repository)
}
