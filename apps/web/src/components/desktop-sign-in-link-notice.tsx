import { createSignal, Show } from 'solid-js'

import { Alert, AlertAction, AlertDescription, AlertTitle } from '@adea-ai/ui/components/ui/alert'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Input } from '@adea-ai/ui/components/ui/input'
import { DESKTOP_SIGN_IN_LINK_MESSAGE } from '../lib/desktop-sign-in-start'

/**
 * Shown when the system browser did not open for sign-in: the sign-in link, selectable, with a
 * Copy action. The attempt stays open, so opening the link in any browser finishes the sign-in.
 */
export function DesktopSignInLinkNotice(props: {
  link: string
  onDismiss(): void
  writeClipboard?: (text: string) => Promise<void>
}) {
  const [copied, setCopied] = createSignal<boolean | undefined>()
  const copy = async () => {
    try {
      await (props.writeClipboard ?? ((text) => navigator.clipboard.writeText(text)))(props.link)
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }
  return (
    <Alert variant="destructive" data-desktop-sign-in-link-notice>
      <AlertTitle>Couldn’t open your browser</AlertTitle>
      <AlertDescription>
        <p>{DESKTOP_SIGN_IN_LINK_MESSAGE}</p>
        <Input
          readonly
          aria-label="Sign-in link"
          value={props.link}
          onFocus={(event) => event.currentTarget.select()}
        />
        <Show when={copied() === false}>
          <p role="status">Couldn’t copy. Select the link and copy it.</p>
        </Show>
      </AlertDescription>
      <AlertAction>
        <Button size="xs" variant="outline" onClick={() => void copy()}>
          {copied() ? 'Copied' : 'Copy link'}
        </Button>
        <Button size="xs" variant="outline" onClick={() => props.onDismiss()}>
          Dismiss
        </Button>
      </AlertAction>
    </Alert>
  )
}
