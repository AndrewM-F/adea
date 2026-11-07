import { createFileRoute } from '@tanstack/solid-router'
import { Heading } from '@adea-ai/ui/components/ui/typography'

import { DeleteAccountForm } from '../../../components/delete-account-form'

export const Route = createFileRoute('/auth/delete-account')({
  head: () => ({ meta: [{ title: 'Delete your account | Adea' }] }),
  component: DeleteAccountPage,
})

/**
 * What deleting an account does, stated before the person confirms. The rule behind it is
 * `deleteAccountForAuthIdentity` in `@adea-ai/db`: refuse rather than orphan.
 */
function DeleteAccountPage() {
  return (
    <main class="auth-shell">
      <section class="auth-panel" aria-labelledby="delete-account-title">
        <p class="auth-eyebrow">Adea account</p>
        <Heading as="h1" size="display" data-auth-title id="delete-account-title">
          Delete your account
        </Heading>
        <p class="auth-introduction">This cannot be undone. Deleting the account:</p>
        <ul class="auth-introduction mt-2 grid list-disc gap-1 ps-5">
          <li>signs it out everywhere, on the web and in every desktop app;</li>
          <li>disconnects every computer it paired, so their relay and sync stop;</li>
          <li>removes it from every workspace it belongs to and withdraws invitations it sent;</li>
          <li>
            closes its personal workspace for good: nobody can open it again, and nothing in it is
            given to anyone;
          </li>
          <li>keeps messages it wrote in shared workspaces, without its name.</li>
        </ul>
        <p class="auth-introduction mt-2">
          Adea refuses, and changes nothing, while the account owns another workspace or other
          people are members of its personal workspace. Nothing on your computers is deleted: the
          desktop app keeps working there without an account.
        </p>
        <DeleteAccountForm />
      </section>
    </main>
  )
}
