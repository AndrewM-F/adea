import { createAsyncResource } from '@adea-ai/state/async-resource'
import { createSignal, For, Show } from 'solid-js'
import { ChevronRight, KeyRound, Laptop, SquareTerminal, Trash2 } from '@lucide/solid'
import { Avatar, AvatarFallback } from '@adea-ai/ui/components/ui/avatar'
import { Button } from '@adea-ai/ui/components/ui/button'
import { itemVariants } from '@adea-ai/ui/components/ui/item'
import { Skeleton } from '@adea-ai/ui/components/ui/skeleton'

import { RemotePageHeader, RemoteSection } from './remote-shell'

const LINKS = [
  { href: '/machines', label: 'Machines', icon: Laptop },
  { href: '/dev', label: 'Dev sessions', icon: SquareTerminal },
  { href: '/auth/reset-password?returnTo=%2Fme', label: 'Change password', icon: KeyRound },
  { href: '/auth/delete-account', label: 'Delete account', icon: Trash2, danger: true },
] as const

async function readProfile() {
  const { createAuthClientAdapter } = await import('@adea-ai/auth/client')
  return (await createAuthClientAdapter().getSession())?.profile ?? null
}

/** The account (Octy Mobile N3, Settings): who is signed in, account links, sign out. */
export function MePage() {
  const [profile] = createAsyncResource(readProfile)
  const [signingOut, setSigningOut] = createSignal(false)
  const name = () => profile()?.displayName || profile()?.email || 'Account'

  async function signOut() {
    setSigningOut(true)
    try {
      const { createAuthClientAdapter } = await import('@adea-ai/auth/client')
      await createAuthClientAdapter().signOut()
    } finally {
      window.location.assign('/auth/sign-in?returnTo=%2Ftoday')
    }
  }

  return (
    <>
      <RemotePageHeader title="Me" />
      <section class="mb-6 flex items-center gap-4">
        <Show
          when={!profile.loading}
          fallback={<Skeleton class="size-12" aria-label="Loading account" />}
        >
          <Avatar size="xl">
            <AvatarFallback name={name()} />
          </Avatar>
        </Show>
        <div class="min-w-0">
          <p class="truncate font-semibold">{profile.loading ? '' : name()}</p>
          <Show when={profile()?.displayName && profile()?.email}>
            <p class="text-muted-foreground truncate text-sm">{profile()?.email}</p>
          </Show>
        </div>
      </section>
      <RemoteSection title="Account">
        <ul class="flex flex-col gap-2">
          <For each={LINKS}>
            {(link) => (
              <li>
                <a
                  href={link.href}
                  class={`${itemVariants({ variant: 'outline' })} hover:bg-surface-hover ${
                    'danger' in link ? 'text-destructive' : ''
                  }`}
                >
                  <link.icon class="size-4 shrink-0" aria-hidden="true" />
                  <span class="flex-1 font-medium">{link.label}</span>
                  <ChevronRight class="text-muted-foreground size-4" aria-hidden="true" />
                </a>
              </li>
            )}
          </For>
        </ul>
      </RemoteSection>
      <Button variant="outline" class="w-full md:w-auto" disabled={signingOut()} onClick={signOut}>
        Sign out
      </Button>
    </>
  )
}
