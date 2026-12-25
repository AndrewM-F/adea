import { Check, ExternalLink } from '@lucide/solid'
import { createSignal, Match, onSettled, Show, Switch } from 'solid-js'

import { parseDesktopCallbackFragment } from '../lib/desktop-auth-navigation'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Heading } from '@adea-ai/ui/components/ui/typography'
import { Input } from '@adea-ai/ui/components/ui/input'
import { TextLink } from '@adea-ai/ui/components/ui/text-link'

type CompletionStatus = 'ready' | 'opened' | 'invalid' | 'early_access'

export function DesktopAuthComplete() {
  const [callbackUrl, setCallbackUrl] = createSignal<string | null>(null)
  const [status, setStatus] = createSignal<CompletionStatus>('ready')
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

  // The `adea://` handoff runs only from a press of "Open ADEA". Without a user
  // gesture Chromium refuses to launch the scheme ("a user gesture is
  // required"), and WebKit starts a navigation that cancels the page's
  // in-flight module imports, so an automatic launch on load fails in one
  // engine and can break the page in the other.
  function openDesktopApp() {
    const url = callbackUrl()
    if (!url) return
    window.location.assign(url)
    if (status() === 'ready') setStatus('opened')
  }

  // Client-only: the callback fragment and the history cleanup need the
  // browser. A server render shows the success state until hydration runs this.
  onSettled(() => {
    // The fragment arrives pre-hydration and is gone by the time this runs
    // (router normalization restores the server-side URL); read the capture.
    const fragment =
      (window as { __ADEA_INITIAL_HASH__?: string }).__ADEA_INITIAL_HASH__ ?? window.location.hash
    const errorParams = new URLSearchParams(fragment.startsWith('#') ? fragment.slice(1) : '')
    if (errorParams.get('error') === 'early_access') {
      // Legacy servers supplied no attempt binding. Show the notice without
      // offering an unbound callback that could interrupt another sign-in.
      window.history.replaceState(null, '', window.location.pathname)
      setStatus('early_access')
      return
    }

    const callback = parseDesktopCallbackFragment(fragment)
    window.history.replaceState(null, '', window.location.pathname)
    if (!callback) {
      setStatus('invalid')
      return
    }
    setCallbackUrl(callback)
    if (new URL(callback).searchParams.get('error') === 'early_access') {
      // "Open ADEA" returns the app to a recoverable state: the pending
      // attempt fails cleanly and the start screen offers sign-in again.
      setStatus('early_access')
      return
    }
    setReturnLink(callback)
  })

  return (
    <Switch>
      <Match when={status() === 'early_access'}>
        <p class="auth-eyebrow">ADEA Desktop</p>
        <Heading as="h1" size="display" data-auth-title id="desktop-auth-complete-title">
          ADEA is in early access
        </Heading>
        <p class="auth-introduction" role="status">
          Please open an issue on GitLab if you&apos;d like to contribute.
        </p>
        <div class="flex flex-wrap items-center gap-3">
          <Show when={callbackUrl()}>
            <Button type="button" onClick={openDesktopApp}>
              Open ADEA
              <ExternalLink aria-hidden="true" />
            </Button>
          </Show>
          {/* The published inline link keeps the icon beside the label: bare
              lucide SVGs are display:block at their intrinsic 24px, which dropped
              the mark onto its own line below the label. */}
          <TextLink
            href="https://gitlab.com/adea-ai/ade/adea"
            target="_blank"
            rel="noreferrer"
            class="inline-flex items-center"
          >
            ADEA on GitLab
            <ExternalLink aria-hidden="true" class="ml-1 size-4 shrink-0" />
          </TextLink>
        </div>
      </Match>
      <Match when={status() === 'invalid'}>
        <p class="auth-eyebrow">ADEA Desktop</p>
        <Heading as="h1" size="display" data-auth-title id="desktop-auth-complete-title">
          Return link expired
        </Heading>
        <p class="auth-introduction">Start sign-in again from ADEA Desktop.</p>
      </Match>
      <Match when={status() === 'ready' || status() === 'opened'}>
        <span class="browser-auth-success-mark" aria-hidden="true">
          <Check />
        </span>
        <p class="auth-eyebrow">Sign-in successful</p>
        <Heading as="h1" size="display" data-auth-title id="desktop-auth-complete-title">
          One more step
        </Heading>
        {/* Signing in is not finished until ADEA takes the link: the button is the step, so the
            page says so plainly rather than reading as done. */}
        <p class="auth-introduction" role="status" aria-live="polite">
          {status() === 'opened'
            ? 'Opening ADEA. You can close this tab.'
            : 'Click Open ADEA to finish signing in.'}
        </p>
        <Button type="button" onClick={openDesktopApp}>
          Open ADEA
          <ExternalLink aria-hidden="true" />
        </Button>
        <Show when={returnLink()}>
          {(link) => (
            <section class="mt-6 text-left" data-cli-return-link aria-label="Command line sign-in">
              <p class="auth-introduction">
                Signing in with <code>adea login</code>? Paste this link into that terminal. Never
                share it.
              </p>
              <Input
                readonly
                aria-label="Return link"
                value={link()}
                onFocus={(event) => event.currentTarget.select()}
              />
              <Button
                variant="outline"
                type="button"
                class="mt-3"
                onClick={() => void copyReturnLink()}
              >
                {copied() ? 'Copied' : 'Copy return link'}
              </Button>
            </section>
          )}
        </Show>
      </Match>
    </Switch>
  )
}
