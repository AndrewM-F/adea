// The desktop half of prompt links (adea#398): the OS opens `adea://prompt/v1/<payload>` (the
// developer app: `adea-dev://`), the open-url channel delivers it here, and the shell holds the one
// latest link until the page takes it (`desktop_prompt_link_take`), announcing it with
// `desktop-prompt-link` so a page already showing takes it at once. Only a link that decodes is
// held; the page shows it as a draft for review and nothing runs, sends or clones on arrival.
import { promptLinkHashFromDesktopUrl } from '@adea-ai/types/prompt-link'

/** Announced when a prompt link is waiting; the payload stays with the shell until taken. */
export const DESKTOP_PROMPT_LINK_EVENT = 'desktop-prompt-link'

export type PromptLinkReceipt = 'not_prompt' | 'refused' | 'delivered'

export function createPromptLinkInbox(input: {
  schemes: readonly string[]
  /** Tells the page a link waits; a failure leaves it waiting for the page's next take. */
  announce: () => void
  /** Brings the window forward. */
  present: () => void
}) {
  let pending: string | undefined
  return {
    /** Whether the URL is a prompt link, and whether it was held. */
    receive(rawUrl: string): PromptLinkReceipt {
      if (!input.schemes.some((scheme) => rawUrl.startsWith(`${scheme}://prompt/`)))
        return 'not_prompt'
      const hash = promptLinkHashFromDesktopUrl(rawUrl, input.schemes)
      if (!hash) return 'refused'
      // Only the latest link waits: an older one the page never took is replaced, not queued.
      pending = hash
      try {
        input.announce()
      } catch {
        // The page takes it on its next mount.
      }
      input.present()
      return 'delivered'
    },
    /** The waiting link's fragment, once. */
    take(): string | null {
      const hash = pending ?? null
      pending = undefined
      return hash
    },
  }
}
