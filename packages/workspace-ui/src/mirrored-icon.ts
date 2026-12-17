/**
 * The marketplace mirrors every plugin logo it compiles to one content-addressed folder at
 * publication. A card loads a logo from there and nowhere else: a vendor's own URL, a favicon or
 * icon service, or any other host would learn which plugins this person browses
 * (docs/privacy.md). Anything else draws the plugin's initials.
 *
 * The <img> that shows one sends no cookies or referrer. An <img> follows redirects, so the
 * path must name a content-addressed file on the mirror exactly: GitLab serves those directly.
 */
const MIRRORED_ICON_ORIGIN = 'https://gitlab.com'
const MIRRORED_ICON_PATH = '/adea-ai/ade/plugins/-/raw/main/catalog-assets/'
const LEGACY_MIRRORED_ICON_PATH = '/adea-ai/ade/plugins/-/raw/catalog-assets/'

const MIRRORED_ICON_FILE = /^icon-[0-9a-f]{32}\.(png|svg|webp|ico)$/

/**
 * The canonical mirror URL when `value` names a mirrored logo exactly, with nothing a browser
 * would rewrite. Legacy `/-/raw/catalog-assets/` URLs from published catalogs are mapped to
 * `/-/raw/main/catalog-assets/`, where the mirrored files live on GitLab.
 */
export function mirroredIconUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return undefined
  }
  // Comparing against the parsed form refuses `..`, percent-encoded dots, backslashes, a port,
  // user info, a query or a fragment, and any upper-case or IDN spelling of the host.
  if (url.href !== value || url.origin !== MIRRORED_ICON_ORIGIN) return undefined
  if (url.username || url.password || url.search || url.hash) return undefined
  const prefix = url.pathname.startsWith(MIRRORED_ICON_PATH)
    ? MIRRORED_ICON_PATH
    : url.pathname.startsWith(LEGACY_MIRRORED_ICON_PATH)
      ? LEGACY_MIRRORED_ICON_PATH
      : undefined
  if (!prefix) return undefined
  const file = url.pathname.slice(prefix.length)
  return MIRRORED_ICON_FILE.test(file)
    ? `${MIRRORED_ICON_ORIGIN}${MIRRORED_ICON_PATH}${file}`
    : undefined
}
