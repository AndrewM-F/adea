import { createFileRoute } from '@tanstack/solid-router'
import { Heading } from '@adea-ai/ui/components/ui/typography'

import { SignInForm } from '../../../components/sign-in-form'
import {
  normalizeDesktopAuthorizationReturnTo,
  takeLinkError,
} from '../../../lib/desktop-auth-navigation'
import { OCTY_HOME } from '../../../lib/remote-navigation'
import { PageToaster } from '../../../components/page-toaster'

export const Route = createFileRoute('/auth/sign-in')({
  head: () => ({ meta: [{ title: 'Sign in | Octy' }] }),
  // The sign-in document only reads returnTo; unknown parameters are ignored.
  validateSearch: (search: Record<string, unknown>) => ({
    returnTo: search.returnTo as string | string[] | undefined,
  }),
  component: SignInPage,
})

function SignInPage() {
  const search = Route.useSearch()
  const requested = () => {
    const value = search()?.returnTo
    if (Array.isArray(value)) return value[0] ?? null
    return typeof value === 'string' ? value : null
  }
  const target = () => {
    const opened = normalizeDesktopAuthorizationReturnTo(requested())
    const url = new URL(opened ?? OCTY_HOME, 'https://octy.invalid')
    const linkExpired = takeLinkError(url)
    return { linkExpired, returnTo: linkExpired ? `${url.pathname}${url.search}` : opened }
  }
  const returnTo = () => target().returnTo
  const desktopFlow = () => returnTo()?.startsWith('/api/auth/desktop/authorize?') ?? false
  // Desktop sign-in connects the Adea app; everything else signs in to Octy.
  const copy = () =>
    desktopFlow()
      ? {
          eyebrow: 'ADEA Desktop',
          title: 'Connect this desktop',
          intro: 'Sign in to return to ADEA Desktop.',
        }
      : { eyebrow: 'Octy', title: 'Sign in', intro: 'Your personal agent, wherever you are.' }

  return (
    <main class="auth-shell">
      <section class="auth-panel" aria-labelledby="browser-auth-title">
        <p class="auth-eyebrow">{copy().eyebrow}</p>
        <Heading as="h1" size="display" data-auth-title id="browser-auth-title">
          {copy().title}
        </Heading>
        <p class="auth-introduction">{copy().intro}</p>
        <SignInForm returnTo={returnTo() ?? OCTY_HOME} linkExpired={target().linkExpired} />
      </section>
      <PageToaster />
    </main>
  )
}
