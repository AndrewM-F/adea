import { createAsyncResource } from '@adea-ai/state/async-resource'
import { createSignal, Show } from 'solid-js'
import {
  Accessibility,
  Bell,
  Database,
  Mic,
  MonitorSmartphone,
  Palette,
  ShieldCheck,
  Users,
} from '@lucide/solid'
import { notifyError } from '@adea-ai/app-ui/lib/notify'
import { Avatar, AvatarFallback } from '@adea-ai/ui/components/ui/avatar'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Skeleton } from '@adea-ai/ui/components/ui/skeleton'

import packageInfo from '../../../package.json'
import { offlineStore } from '../../lib/offline/current'
import { signOutHere } from '../../lib/remote-account'
import { nativeShell } from '../../lib/native/shell'
import { readRemoteProfile } from '../../lib/remote-profile'
import { LinkList, LinkRow } from './link-row'
import { InstallSection } from './native/install-section'
import { RemotePage, RemoteSection } from './shell/remote-page'

/**
 * The account and how Octy looks and behaves here. Each row has its own address, so a link can open
 * it. What runs on a machine is set under Machines, and what agents reach under Connections.
 */
export function SettingsPage() {
  const [profile] = createAsyncResource(readRemoteProfile)
  const [signingOut, setSigningOut] = createSignal(false)
  const name = () => profile()?.displayName || profile()?.email || 'Account'
  const app = nativeShell()
  /** Messages that wait for a network and go with a sign-out, once the person was told. */
  const [losing, setLosing] = createSignal(0)

  async function signOut() {
    const asked = losing() > 0
    setSigningOut(true)
    try {
      const unsent = asked
        ? 0
        : await offlineStore()
            .unsent()
            .then(({ length }) => length)
            .catch(() => 0)
      if (unsent > 0) setLosing(unsent)
      else await signOutHere()
    } catch {
      notifyError("Couldn't sign out", {
        key: 'octy-sign-out',
        description: 'Check your connection and try again.',
      })
    }
    setSigningOut(false)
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
        <LinkList label="Account">
          <LinkRow
            to="/settings/team"
            icon={<Users aria-hidden="true" />}
            title="Workspaces and people"
          />
          <LinkRow
            to="/settings/security"
            icon={<ShieldCheck aria-hidden="true" />}
            title="Security and privacy"
          />
        </LinkList>
      </RemoteSection>
      <RemoteSection title="Octy on this device">
        <LinkList label="Octy on this device">
          <LinkRow
            to="/settings/notifications"
            icon={<Bell aria-hidden="true" />}
            title="Notifications"
          />
          <LinkRow
            to="/settings/appearance"
            icon={<Palette aria-hidden="true" />}
            title="Appearance"
          />
          <LinkRow to="/settings/voice" icon={<Mic aria-hidden="true" />} title="Voice" />
          <LinkRow
            to="/settings/accessibility"
            icon={<Accessibility aria-hidden="true" />}
            title="Accessibility"
          />
          <LinkRow
            to="/settings/data"
            icon={<Database aria-hidden="true" />}
            title="Data and storage"
          />
          <LinkRow
            to="/settings/diagnostics"
            icon={<MonitorSmartphone aria-hidden="true" />}
            title="Devices and diagnostics"
          />
        </LinkList>
      </RemoteSection>
      <InstallSection />
      <Button
        variant={losing() ? 'destructive' : 'outline'}
        class="w-full md:w-auto"
        disabled={signingOut()}
        onBlur={() => setLosing(0)}
        onClick={() => void signOut()}
      >
        {losing() === 0
          ? 'Sign out'
          : losing() === 1
            ? 'Sign out and delete 1 unsent message'
            : `Sign out and delete ${losing()} unsent messages`}
      </Button>
      <p class="text-muted-foreground mt-4 text-xs">
        Octy {packageInfo.version}
        {app ? `, app ${app.channel}` : ''}
      </p>
    </RemotePage>
  )
}
