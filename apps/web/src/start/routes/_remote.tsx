import { Show } from 'solid-js'
import { ClientOnly, createFileRoute, Outlet } from '@tanstack/solid-router'
import { createServerOnlyFn } from '@tanstack/solid-start'
import { getRequestHeader } from '@tanstack/solid-start/server'

import { EarlyAccessNotice } from '../../components/early-access-notice'
import { RemoteShell } from '../../components/remote/remote-shell'
import { ENTRY_ACCESS_HEADER } from '../http-policy.mjs'

/**
 * The worker already gated this document (sign-in, then the account allowlist) and forwarded the
 * decision on an internal header. Client navigations between remote pages were admitted with it.
 */
const readEntryAccess = createServerOnlyFn(() =>
  getRequestHeader(ENTRY_ACCESS_HEADER) === 'denied' ? 'denied' : 'allowed'
)

function Loading() {
  return <div class="bg-background min-h-dvh" aria-busy="true" />
}

/**
 * Octy: your personal agent, from a phone or another computer. Everything
 * below the gate renders in the browser only (the server build drops ClientOnly children). The
 * server sends an empty frame, so a node a proxy injects into the document cannot break
 * hydration of the signed-in pages.
 */
export const Route = createFileRoute('/_remote')({
  loader: () => ({ denied: import.meta.env.SSR ? readEntryAccess() === 'denied' : false }),
  component: RemoteLayout,
})

function RemoteLayout() {
  const access = Route.useLoaderData()
  return (
    <Show when={!access().denied} fallback={<EarlyAccessNotice product="Octy" />}>
      <ClientOnly fallback={<Loading />}>
        <RemoteShell>
          <Outlet />
        </RemoteShell>
      </ClientOnly>
    </Show>
  )
}
