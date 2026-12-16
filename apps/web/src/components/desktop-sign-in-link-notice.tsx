import { createSignal } from 'solid-js'

import { notifyError } from '@adea-ai/app-ui/lib/notify'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Input } from '@adea-ai/ui/components/ui/input'

export const DESKTOP_SIGN_IN_LINK_TITLE = 'Couldn’t open your browser'

/**
 * The body of the toast shown when the system browser did not open for sign-in: the sign-in
 * link, selectable, with a Copy action. The attempt stays open, so opening the link in any
 * browser finishes the sign-in.
 */
export function DesktopSignInLinkNotice(props: {
  link: string
  writeClipboard?: (text: string) => Promise<void>
}) {
  const [copied, setCopied] = createSignal(false)
  const copy = async () => {
    try {
      await (props.writeClipboard ?? ((text) => navigator.clipboard.writeText(text)))(props.link)
      setCopied(true)
    } catch {
      setCopied(false)
      notifyError('Couldn’t copy. Select the link and copy it.', {
        key: 'desktop-sign-in-link-copy',
      })
    }
  }
  return (
    <div class="flex w-full min-w-0 items-center gap-2" data-desktop-sign-in-link-notice>
      <Input
        readonly
        aria-label="Sign-in link"
        class="min-w-0 flex-1"
        value={props.link}
        onFocus={(event) => event.currentTarget.select()}
      />
      <Button size="sm" variant="outline" onClick={() => void copy()}>
        {copied() ? 'Copied' : 'Copy link'}
      </Button>
    </div>
  )
}
