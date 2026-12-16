import { ClientOnly, createFileRoute } from '@tanstack/solid-router'

import { GuestSharePage } from '../../components/guest-share-page'

export const Route = createFileRoute('/guest')({
  head: () => ({
    meta: [
      { title: 'Shared conversation | ADEA' },
      // The page handles a credential-bearing link: keep it out of indexes and never send a Referer.
      { content: 'noindex', name: 'robots' },
      { content: 'no-referrer', name: 'referrer' },
    ],
  }),
  // The link's key lives in the fragment, which only the browser reads.
  component: () => (
    <ClientOnly>
      <GuestSharePage />
    </ClientOnly>
  ),
})
