import { Check, ExternalLink } from '@lucide/solid'
import { createSignal, Match, onSettled, Show, Switch } from 'solid-js'

import { parseDesktopCallbackFragment } from '../lib/desktop-auth-navigation'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Heading } from '@adea-ai/ui/components/ui/typography'
import { Input } from '@adea-ai/ui/components/ui/input'
import { TextLink } from '@adea-ai/ui/components/ui/text-link'

type CompletionStatus = 'opening' | 'opened' | 'invalid' | 'early_access'

export function DesktopAuthComplete() {
  let callbackUrl: string | null = null
  const [status, setStatus] = createSignal<CompletionStatus>('opening')
  // The return link, shown for `adea login` on a machine without a desktop (docs/specs/adea-cli.md).
  // It is useless without the verifier held by the terminal that started the sign-in.
  const [returnLink, setReturnLink] = createSignal<string | null>(null)
  const [copied, setCopied] = createSignal(false)

  async function copyReturnLink() {
    const link = returnLink()
    if (!link) return
    try {
      await navigator.clipboard.writeText(link)
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }

  function openDesktopApp(completed: CompletionStatus = 'opened') {
    if (!callbackUrl) return
    window.location.assign(callbackUrl)
    setStatus(completed)
  }

  // Handing an `adea://` URL to the system browser aborts the page's own
  // navigation. Doing that while the document is still loading stops the load
  // event from ever firing, so the handoff waits until the page has loaded.
  function openDesktopAppWhenLoaded(completed: CompletionStatus = 'opened') {
    const open = () => openDesktopApp(completed)
    if (typeof document === 'undefined' || document.readyState === 'complete') {
      open()
      return
    }
    window.addEventListener('load', open, { once: true })
  }

  // Client-only: the callback fragment, the history cleanup, and the
  // `adea://` handoff all need the browser. A server render shows the
  // in-progress state until hydration runs this.
  onSettled(() => {
    // The fragment arrives pre-hydration and is gone by the time this runs
    // (router normalization restores the server-side URL); read the capture.
    const fragment =
      (window as { __ADEA_INITIAL_HASH__?: string }).__ADEA_INITIAL_HASH__ ?? window.location.hash
    const errorParams = new URLSearchParams(fragment.startsWith('#') ? fragment.slice(1) : '')
    if (errorParams.get('error') === 'early_access') {
      // Return the app to a recoverable state: the pending attempt fails
      // cleanly and the start screen offers sign-in again.
      // Legacy servers supplied no attempt binding. Show the notice without
      // sending an unbound callback that could interrupt another sign-in.
      window.history.replaceState(null, '', window.location.pathname)
      setStatus('early_access')
      return
    }

    callbackUrl = parseDesktopCallbackFragment(fragment)
    window.history.replaceState(null, '', window.location.pathname)
    if (!callbackUrl) {
      setStatus('invalid')
      return
    }
    if (new URL(callbackUrl).searchParams.get('error') === 'early_access') {
      openDesktopAppWhenLoaded('early_access')
      setStatus('early_access')
      return
    }
    setReturnLink(callbackUrl)
    openDesktopAppWhenLoaded()
  })

  return (
    <Switch>
      <Match when={status() === 'early_access'}>
        <p class="auth-eyebrow">ADEA desktop</p>
        <Heading as="h1" size="display" data-auth-title id="desktop-auth-complete-title">
          ADEA is in early access
        </Heading>
        <p class="auth-introduction" role="status">
          Please reach out on github if you&apos;d like to contribute.
        </p>
        <Show when={callbackUrl}>
          <Button
            variant="outline"
            type="button"
            onClick={() => {
              openDesktopApp()
              setStatus('early_access')
            }}
          >
            Open ADEA
            <ExternalLink aria-hidden="true" />
          </Button>
        </Show>
        {/* The published inline link keeps the icon beside the label: bare
            lucide SVGs are display:block at their intrinsic 24px, which dropped
            the mark onto its own line below the label. */}
        <TextLink
          href="https://github.com/adea-ai/adea"
          target="_blank"
          rel="noreferrer"
          class="inline-flex items-center"
        >
          ADEA on GitHub
          <ExternalLink aria-hidden="true" class="ml-1 size-4 shrink-0" />
        </TextLink>
      </Match>
      <Match when={status() === 'invalid'}>
        <p class="auth-eyebrow">ADEA desktop</p>
        <Heading as="h1" size="display" data-auth-title id="desktop-auth-complete-title">
          Return link expired
        </Heading>
        <p class="auth-introduction" role="alert">
          Start sign-in again from the desktop app.
        </p>
      </Match>
      <Match when={status() !== 'early_access' && status() !== 'invalid'}>
        <span class="browser-auth-success-mark" aria-hidden="true">
          <Check />
        </span>
        <p class="auth-eyebrow">Sign-in successful</p>
        <Heading as="h1" size="display" data-auth-title id="desktop-auth-complete-title">
          You’re all set
        </Heading>
        <p class="auth-introduction" role="status" aria-live="polite">
          ADEA {status() === 'opening' ? 'is opening' : 'has been opened'}. You can close this tab
          and continue in the desktop app.
        </p>
        <Button variant="outline" type="button" onClick={() => openDesktopApp()}>
          Open ADEA
          <ExternalLink aria-hidden="true" />
        </Button>
        <Show when={returnLink()}>
          {(link) => (
            <section class="mt-6 text-left" data-cli-return-link aria-label="Command line sign-in">
              <p class="auth-introduction">
                <strong>Signing in from the adea command line?</strong> Copy this return link and
                paste it into the terminal where you ran <code>adea login</code>. Only paste it into
                a terminal you started yourself, and never share it.
              </p>
              <Input
                readonly
                aria-label="Return link"
                value={link()}
                onFocus={(event) => event.currentTarget.select()}
              />
              <Button variant="outline" type="button" onClick={() => void copyReturnLink()}>
                {copied() ? 'Copied' : 'Copy return link'}
              </Button>
            </section>
          )}
        </Show>
      </Match>
    </Switch>
  )
}
