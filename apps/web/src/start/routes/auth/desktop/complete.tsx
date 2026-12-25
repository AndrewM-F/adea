import { createFileRoute } from '@tanstack/solid-router'

import { DesktopAuthComplete } from '../../../../components/desktop-auth-complete'

export const Route = createFileRoute('/auth/desktop/complete')({
  // Not "complete": the page also says one more step is left, or that the link expired.
  head: () => ({ meta: [{ title: 'Sign in to ADEA Desktop | ADEA' }] }),
  component: DesktopAuthCompletePage,
})

function DesktopAuthCompletePage() {
  return (
    <main class="auth-shell">
      <section class="auth-panel" aria-labelledby="desktop-auth-complete-title">
        <DesktopAuthComplete />
      </section>
    </main>
  )
}
