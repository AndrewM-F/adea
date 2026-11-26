/*
 * Cookie import (#646) client model: the sources a client may read, and the
 * preview it shows before committing a plan. A source carries no store path and
 * no cookie value — a client addresses it by id — and the preview is projected
 * from the plan's value-free `factVersions`, so neither half can leak a secret
 * into the surface.
 */
import type { MutationPlan } from '@adea-ai/types/dev-runtime'

/** Mirrors the wire `CookieSource` decoder: id, kind, label, availability. */
export type CookieSource = Readonly<{
  id: string
  kind: 'chrome' | 'chromium' | 'brave' | 'edge' | 'firefox' | 'safari'
  label: string
  availability: 'available' | 'locked' | 'unsupported_format' | 'unsupported' | 'unreadable'
  detail?: string
}>

export type CookieImportPreview = Readonly<{
  planId: string
  planDigest: string
  expiresAt: string
  /** The registrable families the plan would import, sorted for display. */
  domains: readonly string[]
  /** Cookies the plan would write into the lane profile. */
  stagedWrites: number
  /** Cookies already present that the plan would replace. */
  stagedRemovals: number
  /** Source cookies the plan deliberately leaves alone. */
  skipped: number
  blockers: readonly string[]
}>

const browserLabels: Record<CookieSource['kind'], string> = {
  chrome: 'Google Chrome',
  chromium: 'Chromium',
  brave: 'Brave',
  edge: 'Microsoft Edge',
  firefox: 'Firefox',
  safari: 'Safari',
}

export function cookieSourceLabel(source: CookieSource): string {
  return source.label.trim().length > 0 ? source.label : browserLabels[source.kind]
}

/**
 * A source that cannot be read is still a row: the surface states why instead
 * of hiding a browser the user knows is installed.
 */
export function cookieSourceState(source: CookieSource): Readonly<{
  selectable: boolean
  note: string
}> {
  switch (source.availability) {
    case 'available':
      return { selectable: true, note: '' }
    case 'locked':
      return {
        selectable: false,
        note: 'Locked by the browser. Quit it, then reload.',
      }
    case 'unsupported_format':
      return {
        selectable: false,
        note: 'Cookie format not supported.',
      }
    case 'unsupported':
      // The host names the reason ("app-bound encryption"); the row says it rather than hiding.
      return {
        selectable: false,
        note: source.detail ? `Not supported: ${source.detail}.` : 'Not supported on this system.',
      }
    case 'unreadable':
      return {
        selectable: false,
        note: 'The profile exists but could not be read.',
      }
  }
}

function countOf(value: string | undefined): number {
  const parsed = Number(value ?? '0')
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0
}

/** Projects the value-free plan facts into the preview the surface renders. */
export function previewFromPlan(plan: MutationPlan): CookieImportPreview {
  const facts = plan.factVersions
  return {
    planId: plan.id,
    planDigest: plan.digest,
    expiresAt: plan.expiresAt,
    domains: (facts.domains ?? '')
      .split(',')
      .map((domain) => domain.trim())
      .filter((domain) => domain.length > 0),
    stagedWrites: countOf(facts.stagedWrites),
    stagedRemovals: countOf(facts.stagedRemovals),
    skipped: countOf(facts.skipped),
    blockers: plan.blockers.map((blocker) => blocker.message),
  }
}

export function previewSummary(preview: CookieImportPreview): string {
  if (preview.stagedWrites === 0 && preview.stagedRemovals === 0)
    return `Nothing to import from ${preview.domains.length} selected ${
      preview.domains.length === 1 ? 'family' : 'families'
    }.`
  const parts = [
    `${preview.stagedWrites} ${preview.stagedWrites === 1 ? 'cookie' : 'cookies'} to import`,
  ]
  if (preview.stagedRemovals > 0)
    parts.push(
      `${preview.stagedRemovals} ${preview.stagedRemovals === 1 ? 'cookie' : 'cookies'} replaced`
    )
  if (preview.skipped > 0) parts.push(`${preview.skipped} skipped`)
  return `${parts.join(' · ')} across ${preview.domains.length} ${
    preview.domains.length === 1 ? 'family' : 'families'
  }.`
}

/**
 * A plan expires and can carry blockers; both refuse the commit rather than
 * letting a stale digest look like a successful import.
 */
export function canCommit(preview: CookieImportPreview, now: string): boolean {
  if (preview.blockers.length > 0) return false
  if (preview.stagedWrites === 0 && preview.stagedRemovals === 0) return false
  const expiresAt = Date.parse(preview.expiresAt)
  const nowMs = Date.parse(now)
  if (!Number.isFinite(expiresAt) || !Number.isFinite(nowMs)) return false
  return expiresAt > nowMs
}

export function importOutcomeMessage(result: {
  imported: number
  skipped: number
  rolledBack: boolean
}): string {
  if (result.rolledBack) return 'Import failed. Nothing changed.'
  const imported = `${result.imported} ${result.imported === 1 ? 'cookie' : 'cookies'} imported`
  return result.skipped > 0 ? `${imported} · ${result.skipped} skipped.` : `${imported}.`
}

/** Mirrors the wire `CookieSourceDomain`: a domain family and its cookie count, no values. */
export type CookieSourceDomain = Readonly<{
  domain: string
  cookies: number
  importable?: boolean
}>

/** The most domains one import plan takes (the plan's own bound). */
export const COOKIE_IMPORT_MAX_DOMAINS = 128

/** The listed domains whose name holds `query` (case-insensitive), in the source's order. */
export function filterCookieDomains(
  domains: readonly CookieSourceDomain[],
  query: string
): readonly CookieSourceDomain[] {
  const needle = query.trim().toLowerCase()
  return needle.length === 0 ? domains : domains.filter((entry) => entry.domain.includes(needle))
}

/**
 * A domain the person typed, as the plan reads it: a bare host, lowercase, without a scheme, a
 * path or a leading dot. Undefined when it is not a host the plan could import.
 */
export function typedCookieDomain(text: string): string | undefined {
  let host = text.trim().toLowerCase()
  if (host.length === 0 || host.length > 253) return undefined
  // A pasted address: keep its host.
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//.exec(host)
  if (scheme) host = host.slice(scheme[0].length)
  host = host.split(/[/?#]/, 1)[0] ?? ''
  host = host.replace(/^\.+/, '')
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) return undefined
  if (host.split('.').some((label) => label.length === 0 || label.length > 63)) return undefined
  return host
}

/** One cookie count as the list shows it. */
export function cookieCountLabel(count: number): string {
  return count === 1 ? '1 cookie' : `${count.toLocaleString('en-US')} cookies`
}
