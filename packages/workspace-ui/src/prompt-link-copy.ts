// Copy prompt link (adea#398): the new conversation draft as a shareable link. The prompt rides in
// the link's fragment, so a server never logs it; a draft that looks like it holds a credential, or
// that hides characters, is refused instead of shared. The codec loads on first use.
import type { PromptLinkFailure } from '@adea-ai/types/prompt-link'

const REFUSALS: Record<PromptLinkFailure, string> = {
  malformed: 'Write a prompt first.',
  too_large: 'The draft is too long for a link.',
  unsupported_version: 'This draft cannot be shared as a link.',
  hidden_characters: 'The draft holds hidden characters, so it was not shared.',
  unrecognized_reference: 'The link names a page ADEA does not recognize.',
  credential: 'The draft looks like it holds a token or key, so it was not shared.',
}

export type PromptLinkCopyOutcome =
  | Readonly<{ ok: true; url: string }>
  | Readonly<{ ok: false; message: string }>

/** The link for a draft and whether it reached the clipboard. */
export async function copyPromptLink(
  draft: string,
  webUrl: (payload: string) => string,
  writeText: (text: string) => Promise<void> = (text) => navigator.clipboard.writeText(text)
): Promise<PromptLinkCopyOutcome> {
  const { encodePromptLink } = await import('@adea-ai/types/prompt-link')
  const built = encodePromptLink({ prompt: draft })
  if (!built.ok || !built.payload)
    return { ok: false, message: REFUSALS[built.ok ? 'malformed' : built.reason] }
  const url = webUrl(built.payload)
  try {
    await writeText(url)
  } catch {
    return { ok: false, message: 'The link could not be copied.' }
  }
  return { ok: true, url }
}
