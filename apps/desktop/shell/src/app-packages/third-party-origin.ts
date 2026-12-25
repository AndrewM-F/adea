export const THIRD_PARTY_SOURCE_ID = 'third-party'

/** The repository an app's release URL belongs to, across releases of that repository. */
export function thirdPartyReleaseRepository(input: string | undefined): string | undefined {
  if (!input || !URL.canParse(input)) return undefined
  const url = new URL(input)
  if (url.username || url.password || url.hash || url.search) return undefined
  if (url.protocol !== 'https:') return undefined
  if (url.host === 'github.com') {
    const owner = /^\/(?<repo>[a-z0-9_.-]+\/[a-z0-9_.-]+)\/releases\/download\/[^/]+\/[^/]+$/i.exec(
      url.pathname
    )?.groups?.repo
    return owner && `github.com/${owner.toLowerCase()}`
  }
  if (url.host === 'gitlab.com') {
    const id = /^\/api\/v4\/projects\/(?<id>\d+)\/packages\/generic\/[^/]+\/[^/]+\/[^/]+$/.exec(
      url.pathname
    )?.groups?.id
    return id && `gitlab.com/${id}`
  }
  return undefined
}

/** Where GitHub serves a repository's files, under the same `owner/repository` paths. */
const GITHUB_FILE_HOSTS = new Set(['raw.githubusercontent.com', 'codeload.github.com'])

/**
 * The project a package link on GitHub or GitLab.com belongs to: anyone can publish there, so the
 * site says nothing about who did.
 */
export function linkRepository(input: string): string | undefined {
  const release = thirdPartyReleaseRepository(input)
  if (release || !URL.canParse(input)) return release
  const url = new URL(input)
  const host = GITHUB_FILE_HOSTS.has(url.host) ? 'github.com' : url.host
  if (host !== 'github.com' && host !== 'gitlab.com' && host !== 'gist.githubusercontent.com')
    return undefined
  // GitLab projects may sit in subgroups; `/-/` ends the project's path.
  const path = url.pathname.split('/-/')[0]!.split('/').filter(Boolean)
  const project = host === 'gitlab.com' && url.pathname.includes('/-/') ? path : path.slice(0, 2)
  return `${host}/${project.join('/').toLowerCase()}`
}
