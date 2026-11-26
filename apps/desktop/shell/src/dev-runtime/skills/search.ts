// Skill search behind a replaceable provider. The one provider today is the anonymous skills.sh
// keyword search: no account, no token, no telemetry. Its stability and quota are not promised,
// so it is bounded on every side (query, results, response bytes, time, rate) and a failed search
// never stands in the way of previewing a known source.
//
// Results are untrusted text. Labels are cut to plain bounded text with control and bidi marks
// removed, ids and sources must match strict shapes, and the only URL a result carries is built
// here on an allowlisted https host. Search metadata is never enough to install: #276 installs
// only from a resolved, pinned preview.
import type { SkillSearchHit } from '../../../../../../packages/types/src/dev-runtime'

import { SkillError } from './errors'

type SkillSearchOptions = Readonly<{ limit?: number; signal?: AbortSignal }>

export interface SkillSearchProvider {
  readonly id: string
  search(query: string, options?: SkillSearchOptions): Promise<SkillSearchPage>
}

type SkillSearchPage = Readonly<{ results: readonly SkillSearchHit[]; cached: boolean }>

const SKILL_SEARCH_LIMITS = Object.freeze({
  queryMin: 2,
  queryMax: 64,
  results: 20,
  responseBytes: 256 * 1024,
  timeoutMs: 8_000,
  cacheMs: 5 * 60_000,
  cacheEntries: 100,
  backoffMaxMs: 60_000,
})

/** Hosts a search result or a preview source may point at. */
const SKILL_URL_HOSTS: ReadonlySet<string> = new Set(['github.com', 'gitlab.com', 'skills.sh'])

const SKILLS_SH_ORIGIN = 'https://skills.sh'

/** Plain, bounded label text: no control, format (bidi, zero-width) or markup characters. */
export function sanitizeLabel(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}]+/gu, ' ')
    .replace(/[<>`"'\\]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .trim()
  return text.length > 0 ? text : undefined
}

/** An https URL on an allowlisted host, or `undefined`. */
export function safeSkillUrl(value: string): URL | undefined {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return undefined
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return undefined
  return SKILL_URL_HOSTS.has(url.hostname.toLowerCase()) ? url : undefined
}

const GITHUB_SOURCE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/
const HOST_SOURCE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/
const SKILL_SLUG = /^[A-Za-z0-9._:@-]{1,128}$/

/** Decodes and cleans one skills.sh search reply; anything malformed is an `upstream` error. */
export function decodeSkillsShResponse(value: unknown, limit: number): SkillSearchHit[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new SkillError('upstream', 'search returned an unexpected response')
  const skills = (value as { skills?: unknown }).skills
  if (!Array.isArray(skills))
    throw new SkillError('upstream', 'search returned an unexpected response')
  const hits: SkillSearchHit[] = []
  const seen = new Set<string>()
  for (const raw of skills.slice(0, 100)) {
    if (hits.length >= limit) break
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue
    const item = raw as Record<string, unknown>
    const source = typeof item.source === 'string' ? item.source.trim() : ''
    const skillId = typeof item.skillId === 'string' ? item.skillId.trim() : ''
    const sourceKind = GITHUB_SOURCE.test(source)
      ? 'github'
      : HOST_SOURCE.test(source)
        ? 'well-known'
        : undefined
    if (!sourceKind || !SKILL_SLUG.test(skillId)) continue
    const id = `${source}/${skillId}`
    if (seen.has(id)) continue
    const name = sanitizeLabel(item.name, 128) ?? sanitizeLabel(skillId, 128)
    if (!name) continue
    const url = safeSkillUrl(
      `${SKILLS_SH_ORIGIN}/${id.split('/').map(encodeURIComponent).join('/')}`
    )
    if (!url) continue
    const installs =
      typeof item.installs === 'number' && Number.isSafeInteger(item.installs) && item.installs >= 0
        ? item.installs
        : undefined
    seen.add(id)
    hits.push({
      id,
      name,
      source,
      sourceKind,
      ...(installs === undefined ? {} : { installs }),
      url: url.href,
    })
  }
  return hits
}

/** `Retry-After` in milliseconds: delta seconds or an HTTP date. */
export function retryAfterMs(header: string | null, now: number): number | undefined {
  if (!header) return undefined
  const trimmed = header.trim()
  if (/^\d{1,6}$/.test(trimmed)) return Number(trimmed) * 1000
  const at = Date.parse(trimmed)
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined
}

/** The query as it is sent, or `undefined` when too little of it is left to search for. */
export function normalizeQuery(query: string): string | undefined {
  const text = sanitizeLabel(query, SKILL_SEARCH_LIMITS.queryMax) ?? ''
  return text.length < SKILL_SEARCH_LIMITS.queryMin ? undefined : text
}

async function readBoundedJson(response: Response, max: number): Promise<unknown> {
  const type = response.headers.get('content-type') ?? ''
  if (!/^application\/json\b/i.test(type))
    throw new SkillError('upstream', 'search did not return JSON')
  const reader = response.body?.getReader()
  if (!reader) throw new SkillError('upstream', 'search returned no body')
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > max) {
      await reader.cancel().catch(() => {})
      throw new SkillError('upstream', 'search response is too large')
    }
    chunks.push(value)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new SkillError('upstream', 'search returned malformed JSON')
  }
}

export type SkillsShSearchOptions = Readonly<{
  fetch?: typeof fetch
  now?: () => number
  /** For tests; production always uses skills.sh. */
  origin?: string
  timeoutMs?: number
}>

/** The anonymous skills.sh search (`GET /api/search?q=`), cached, bounded and rate-aware. */
export function createSkillsShSearch(options: SkillsShSearchOptions = {}): SkillSearchProvider {
  const fetchImpl = options.fetch ?? fetch
  const now = options.now ?? Date.now
  const origin = options.origin ?? SKILLS_SH_ORIGIN
  const timeoutMs = options.timeoutMs ?? SKILL_SEARCH_LIMITS.timeoutMs
  const cache = new Map<string, { at: number; results: readonly SkillSearchHit[] }>()
  let blockedUntil = 0
  let strikes = 0

  return {
    id: 'skills.sh',
    async search(query, searchOptions = {}) {
      const text = normalizeQuery(query)
      // Too little is left to search for (one character, or only control or invisible ones): no
      // match and nothing to retry, so no request is sent.
      if (text === undefined) return { results: [], cached: false }
      const limit = Math.max(1, Math.min(SKILL_SEARCH_LIMITS.results, searchOptions.limit ?? 10))
      const key = `${text.toLowerCase()}\0${limit}`
      const hit = cache.get(key)
      if (hit && now() - hit.at < SKILL_SEARCH_LIMITS.cacheMs)
        return { results: hit.results, cached: true }
      // While rate-limited, nothing is sent: waiting out the provider is the only way past it.
      if (now() < blockedUntil)
        throw new SkillError('rate-limited', 'search is rate-limited', blockedUntil - now())
      if (searchOptions.signal?.aborted) throw new SkillError('cancelled', 'search was cancelled')
      const timeout = AbortSignal.timeout(timeoutMs)
      const signal = searchOptions.signal
        ? AbortSignal.any([searchOptions.signal, timeout])
        : timeout
      const url = new URL('/api/search', origin)
      url.searchParams.set('q', text)
      let response: Response
      try {
        response = await fetchImpl(url, {
          signal,
          redirect: 'error',
          headers: { accept: 'application/json' },
        })
      } catch (error) {
        if (searchOptions.signal?.aborted) throw new SkillError('cancelled', 'search was cancelled')
        if (timeout.aborted) throw new SkillError('offline', 'search timed out')
        throw new SkillError(
          'offline',
          error instanceof Error ? error.message : 'search is unreachable'
        )
      }
      if (response.status === 429) {
        strikes += 1
        const backoff = Math.min(
          SKILL_SEARCH_LIMITS.backoffMaxMs,
          retryAfterMs(response.headers.get('retry-after'), now()) ?? 1000 * 2 ** (strikes - 1)
        )
        blockedUntil = now() + backoff
        await response.body?.cancel().catch(() => {})
        throw new SkillError('rate-limited', 'search is rate-limited', backoff)
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw new SkillError('upstream', `search answered ${response.status}`)
      }
      strikes = 0
      let body: unknown
      try {
        body = await readBoundedJson(response, SKILL_SEARCH_LIMITS.responseBytes)
      } catch (error) {
        if (searchOptions.signal?.aborted) throw new SkillError('cancelled', 'search was cancelled')
        if (timeout.aborted) throw new SkillError('offline', 'search timed out')
        throw error
      }
      const results = decodeSkillsShResponse(body, limit)
      cache.set(key, { at: now(), results })
      while (cache.size > SKILL_SEARCH_LIMITS.cacheEntries) cache.delete(cache.keys().next().value!)
      return { results, cached: false }
    },
  }
}
