import { createFileRoute } from '@tanstack/solid-router'
import { Heading } from '@adea-ai/ui/components/ui/typography'

import { PasswordResetForm } from '../../../components/password-reset-form'
import { normalizeDesktopAuthorizationReturnTo } from '../../../lib/desktop-auth-navigation'
import { PageToaster } from '../../../components/page-toaster'

function first(value: unknown): string | null {
  const item = Array.isArray(value) ? value[0] : value
  return typeof item === 'string' && item !== '' ? item : null
}

export const Route = createFileRoute('/auth/reset-password')({
  // The emailed token is in this page's address: never send it on as a referrer.
  head: () => ({
    meta: [{ title: 'Reset your password | Octy' }, { name: 'referrer', content: 'no-referrer' }],
  }),
  // Better Auth lands here with `?token=` for a valid link or `?error=INVALID_TOKEN`.
  validateSearch: (search: Record<string, unknown>) => ({
    token: first(search.token) ?? undefined,
    error: first(search.error) ?? undefined,
    returnTo: first(search.returnTo) ?? undefined,
  }),
  component: PasswordResetPage,
})

function PasswordResetPage() {
  const search = Route.useSearch()
  const token = () => search()?.token ?? null
  return (
    <main class="auth-shell">
      <section class="auth-panel" aria-labelledby="password-reset-title">
        <p class="auth-eyebrow">Account</p>
        <Heading as="h1" size="display" data-auth-title id="password-reset-title">
          {token() ? 'Choose a new password' : 'Reset your password'}
        </Heading>
        <p class="auth-introduction">
          {token() ? 'This signs out every device.' : 'We’ll email you a reset link.'}
        </p>
        <PasswordResetForm
          token={token()}
          invalidLink={search()?.error !== undefined}
          returnTo={normalizeDesktopAuthorizationReturnTo(search()?.returnTo)}
        />
      </section>
      <PageToaster />
    </main>
  )
}
