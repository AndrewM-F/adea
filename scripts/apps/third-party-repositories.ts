import {
  fetchBytes,
  fetchJson,
  SourceFetchError,
} from '../../apps/desktop/shell/src/app-packages/fetch'

export type Repository = Readonly<{
  forge: 'github.com' | 'gitlab.com'
  path: string
}>

type Asset = Readonly<{ name: string; url: string; bytes?: number }>

export type AppRelease = Readonly<{
  manifest: Buffer
  assets: readonly Asset[]
}>

const PAGE_SIZE = 100
const MAX_PAGES = 10
const API_BYTES = 8 * 1024 * 1024
const MANIFEST_BYTES = 64 * 1024
const TIMEOUT_MS = 30_000

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

export function publicRepository(input: string): Repository | undefined {
  let url: URL
  try {
    url = new URL(input)
  } catch {
    return undefined
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    url.search ||
    url.hash ||
    (url.hostname !== 'github.com' && url.hostname !== 'gitlab.com')
  )
    return undefined
  const path = url.pathname.replace(/^\//, '').replace(/\/$/, '')
  const parts = path.split('/')
  if (
    parts.length < 2 ||
    parts.length > 21 ||
    (url.hostname === 'github.com' && parts.length !== 2) ||
    !parts.every((part) => /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/.test(part))
  )
    return undefined
  return { forge: url.hostname, path }
}

function discoveredRepository(forge: Repository['forge'], value: unknown): Repository | undefined {
  const result = record(value)
  if (!result) return undefined
  const path =
    forge === 'github.com'
      ? result.private === false && result.full_name
      : result.visibility === 'public' && result.path_with_namespace
  return typeof path === 'string' ? publicRepository(`https://${forge}/${path}`) : undefined
}

export async function topicRepositories(
  fetcher: typeof fetch,
  githubToken?: string
): Promise<readonly Repository[]> {
  const repositories: Repository[] = []
  for (const forge of ['github.com', 'gitlab.com'] as const) {
    for (let page = 1; page <= MAX_PAGES; page++) {
      const url =
        forge === 'github.com'
          ? `https://api.github.com/search/repositories?q=topic%3Aadea-app+is%3Apublic&per_page=${PAGE_SIZE}&page=${page}`
          : `https://gitlab.com/api/v4/projects?topic=adea-app&visibility=public&per_page=${PAGE_SIZE}&page=${page}`
      const result = await fetchJson(url, {
        fetch: fetcher,
        timeoutMs: TIMEOUT_MS,
        maxBytes: API_BYTES,
        ...(forge === 'github.com' && githubToken
          ? {
              auth: { header: 'Authorization', value: `Bearer ${githubToken}` },
              authOrigin: 'https://api.github.com',
            }
          : {}),
      })
      const items = forge === 'github.com' ? record(result)?.items : result
      if (!Array.isArray(items)) throw new Error(`${forge} returned an invalid topic result`)
      if (record(result)?.incomplete_results === true)
        throw new Error('GitHub topic search incomplete')
      for (const item of items) {
        const repository = discoveredRepository(forge, item)
        if (repository) repositories.push(repository)
      }
      if (items.length < PAGE_SIZE) break
    }
  }
  return repositories
}

function githubAssets(value: unknown, path: string, tag: string): readonly Asset[] {
  const prefix = `https://github.com/${path}/releases/download/${encodeURIComponent(tag)}/`
  if (!Array.isArray(value)) return []
  return value.flatMap((raw) => {
    const asset = record(raw)
    if (
      typeof asset?.name !== 'string' ||
      asset.state !== 'uploaded' ||
      asset.browser_download_url !== `${prefix}${encodeURIComponent(asset.name)}` ||
      typeof asset.size !== 'number' ||
      !Number.isSafeInteger(asset.size) ||
      asset.size <= 0
    )
      return []
    return [{ name: asset.name, url: asset.browser_download_url, bytes: asset.size }]
  })
}

function gitlabAssets(value: unknown, projectId: number): readonly Asset[] {
  const links = record(value)?.links
  if (!Array.isArray(links)) return []
  return links.flatMap((raw) => {
    const asset = record(raw)
    if (typeof asset?.name !== 'string' || typeof asset.url !== 'string') return []
    const prefix = `https://gitlab.com/api/v4/projects/${projectId}/packages/generic/`
    if (!asset.url.startsWith(prefix)) return []
    const parts = asset.url.slice(prefix.length).split('/')
    if (
      parts.length !== 3 ||
      !parts.every((part) => /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(part)) ||
      parts[2] !== asset.name
    )
      return []
    return [{ name: asset.name, url: asset.url }]
  })
}

/** Reads only public release metadata and the manifest at its release tag or commit. */
export async function latestAppRelease(
  repo: Repository,
  fetcher: typeof fetch
): Promise<AppRelease | undefined> {
  const apiOptions = { fetch: fetcher, timeoutMs: TIMEOUT_MS, maxBytes: API_BYTES }
  const manifestOptions = { ...apiOptions, maxBytes: MANIFEST_BYTES }
  try {
    if (repo.forge === 'github.com') {
      const { path } = repo
      const release = record(
        await fetchJson(`https://api.github.com/repos/${path}/releases/latest`, apiOptions)
      )
      const tag = release?.tag_name
      if (typeof tag !== 'string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/.test(tag))
        return undefined
      const manifest = await fetchBytes(
        `https://raw.githubusercontent.com/${path}/refs/tags/${tag}/adea-app.json`,
        manifestOptions
      )
      return { manifest, assets: githubAssets(release?.assets, path, tag) }
    }

    const api = 'https://gitlab.com/api/v4/projects'
    const project = record(await fetchJson(`${api}/${encodeURIComponent(repo.path)}`, apiOptions))
    if (
      project?.visibility !== 'public' ||
      typeof project.id !== 'number' ||
      !Number.isSafeInteger(project.id)
    )
      return undefined
    const root = `${api}/${project.id}`
    const release = record(await fetchJson(`${root}/releases/permalink/latest`, apiOptions))
    const commit = record(release?.commit)?.id
    if (typeof commit !== 'string' || !/^[a-f0-9]{40}$/.test(commit)) return undefined
    const manifest = await fetchBytes(
      `${root}/repository/files/adea-app.json/raw?ref=${commit}`,
      manifestOptions
    )
    return { manifest, assets: gitlabAssets(release?.assets, project.id) }
  } catch (error) {
    if (error instanceof SourceFetchError && error.code === 'not_found') return undefined
    throw error
  }
}

/** These are forge-operated endpoints, including the CDN hops for public release objects. */
export function publicForgeFetch(fetcher: typeof fetch): typeof fetch {
  return (async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    const allowed =
      [
        'https://api.github.com',
        'https://github.com',
        'https://raw.githubusercontent.com',
        'https://release-assets.githubusercontent.com',
        'https://objects.githubusercontent.com',
        'https://gitlab.com',
      ].includes(url.origin) ||
      (url.origin === 'https://storage.googleapis.com' &&
        url.pathname.startsWith('/gitlab-com-packages/'))
    if (!allowed || url.username || url.password) throw new Error('unsupported forge URL')
    return fetcher(url, init)
  }) as typeof fetch
}
