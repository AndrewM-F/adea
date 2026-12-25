// Where a prompt link (adea#398) reaches a window: the location fragment (`#prompt/v1/…`), which a
// web link carries and which the desktop shell writes when the OS opens `adea://prompt/v1/…`. The
// fragment is read once and taken out of the address at once, so the prompt is not kept in the
// history, re-opened by a reload, or sent anywhere. The decoder loads only when a link arrives.
import type { PromptLinkResult } from '@adea-ai/types/prompt-link'

const PREFIX = '#prompt/'

type Location = Pick<Window, 'location' | 'history' | 'addEventListener' | 'removeEventListener'>

/** Reads and clears a prompt link in the fragment; undefined when there is none. */
async function takePromptLink(win: Location): Promise<PromptLinkResult | undefined> {
  const hash = win.location.hash
  if (!hash.startsWith(PREFIX)) return undefined
  win.history.replaceState(win.history.state, '', `${win.location.pathname}${win.location.search}`)
  const { decodePromptLinkHash } = await import('@adea-ai/types/prompt-link')
  return decodePromptLinkHash(hash) ?? undefined
}

/** The link under review, until the person closes it. */
let underReview: PromptLinkResult | undefined

/** The person closed the review: a workspace opened after this does not show the link again. */
export function closePromptLinkReview(): void {
  underReview = undefined
}

/**
 * Calls `onLink` for the link the window opened with and for each one that arrives later. A link
 * whose review is still open is given again to the workspace that replaces the one showing it: a
 * desktop with a saved sign-in opens its local workspace first and moves a moment later.
 */
export function watchPromptLinks(
  win: Location,
  onLink: (result: PromptLinkResult) => void
): () => void {
  let alive = true
  let given = false
  const read = () =>
    takePromptLink(win).then((result) => {
      if (!result) return
      underReview = result
      given = true
      if (alive) onLink(result)
    })
  void read().then(() => {
    if (alive && !given && underReview) onLink(underReview)
  })
  win.addEventListener('hashchange', read)
  return () => {
    alive = false
    win.removeEventListener('hashchange', read)
  }
}

/** The desktop link for a payload this window decoded: the same draft, opened in the app. */
export async function desktopPromptLinkUrl(result: PromptLinkResult): Promise<string | undefined> {
  if (!result.ok) return undefined
  const { encodePromptLink } = await import('@adea-ai/types/prompt-link')
  const built = encodePromptLink(result.link)
  return built.payload ? `adea://prompt/v1/${built.payload}` : undefined
}
