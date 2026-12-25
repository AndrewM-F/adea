import { createAsyncResource } from '@adea-ai/state/async-resource'
import { createSignal, For, Show } from 'solid-js'
import { ChevronRight, KeyRound, SquareTerminal, Trash2, Users } from '@lucide/solid'
import { Avatar, AvatarFallback } from '@adea-ai/ui/components/ui/avatar'
import { Button } from '@adea-ai/ui/components/ui/button'
import { itemVariants } from '@adea-ai/ui/components/ui/item'
import { Skeleton } from '@adea-ai/ui/components/ui/skeleton'

import { writeLastConversation } from '../../lib/remote-navigation'
import { readRemoteProfile } from '../../lib/remote-profile'
import { InstallSection } from './native/install-section'
import { RemotePage, RemoteSection } from './shell/remote-page'

const LINKS = [
  { href: '/settings/team', label: 'People and agents', icon: Users },
  { href: '/dev', label: 'Dev sessions', icon: SquareTerminal },
  { href: '/auth/reset-password?returnTo=%2Fsettings', label: 'Change password', icon: KeyRound },
  { href: '/auth/delete-account', label: 'Delete account', icon: Trash2, danger: true },
] as const

/** The account and settings: who is signed in, account links, sign out. */
export function SettingsPage() {
  const [profile] = createAsyncResource(readRemoteProfile)
  const [signingOut, setSigningOut] = createSignal(false)
  const name = () => profile()?.displayName || profile()?.email || 'Account'

  async function signOut() {
    setSigningOut(true)
    try {
      const { createAuthClientAdapter } = await import('@adea-ai/auth/client')
      await createAuthClientAdapter().signOut()
    } finally {
      writeLastConversation(undefined)
      window.location.assign('/auth/sign-in?returnTo=%2Fhome')
    }
  }

  return (
    <RemotePage title="Settings">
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
      <InstallSection />
      <Button variant="outline" class="w-full md:w-auto" disabled={signingOut()} onClick={signOut}>
        Sign out
      </Button>
    </RemotePage>
  )
}
