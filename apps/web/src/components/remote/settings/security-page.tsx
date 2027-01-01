import { createSignal, For, Match, Show, Switch } from 'solid-js'
import { KeyRound, Laptop, Smartphone, Trash2 } from '@lucide/solid'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { notifyError } from '@adea-ai/app-ui/lib/notify'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import {
  ItemDescription,
  ItemGroup,
  ItemGroupEntry,
  ItemTitle,
} from '@adea-ai/ui/components/ui/item'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'
import { Switch as Toggle } from '@adea-ai/ui/components/ui/switch'

import { createAsyncResource } from '@adea-ai/state/async-resource'
import {
  appLockDetail,
  appLockSupported,
  readAppLock,
  setAppLock,
  type AppLockState,
} from '../../../lib/native/app-lock'
import { loadSignIns, signInName, signOutDevice, type SignIn } from '../../../lib/remote-account'
import { RemoteSignedOutError, seenAgo } from '../../../lib/remote-machines'
import { useAction } from '../dev-session-status'
import { LinkList, LinkRow } from '../link-row'
import { RefreshButton } from '../remote-machines-view'
import { RemotePage, RemoteSection } from '../shell/remote-page'
import { SignedOut } from '../signed-out'

/**
 * Who can reach the account: the browsers and apps signed in to it, and its password. Machines that
 * run work are not here: they are approved and removed under Machines.
 */
export function SecurityPage() {
  const [signIns, { refetch }] = createAsyncResource(loadSignIns)
  return (
    <RemotePage
      title="Security and privacy"
      back="/settings"
      actions={<RefreshButton busy={signIns.loading} onRefresh={refetch} />}
    >
      <RemoteSection
        title="Signed in"
        {...(signIns.latest ? { count: signIns.latest.length } : {})}
      >
        <Switch>
          <Match when={signIns.error instanceof RemoteSignedOutError}>
            <SignedOut detail="Sign in again to see where you are signed in." />
          </Match>
          <Match when={signIns.error && !signIns.latest}>
            <EmptyState
              announceAs="alert"
              title="Could not load your devices"
              detail="Check your connection."
              actionLabel="Try again"
              action={() => refetch()}
            />
          </Match>
          <Match when={!signIns.latest}>
            <LoadingSkeleton label="Loading your devices" count={2} />
          </Match>
          <Match when={signIns.latest}>
            {(list) => (
              <ItemGroup listLabel="Signed in">
                <For each={list()} keyed={(entry) => entry.id}>
                  {(entry) => <SignInRow entry={entry()} onDone={refetch} />}
                </For>
              </ItemGroup>
            )}
          </Match>
        </Switch>
      </RemoteSection>
      <Show when={appLockSupported()}>
        <AppLockSection />
      </Show>
      <RemoteSection title="Account">
        <LinkList label="Account">
          <LinkRow
            href="/auth/reset-password?returnTo=%2Fsettings%2Fsecurity"
            icon={<KeyRound aria-hidden="true" />}
            title="Change password"
            description="Signs out every device"
          />
          <LinkRow
            href="/auth/delete-account"
            icon={<Trash2 aria-hidden="true" />}
            title="Delete account"
            danger
          />
        </LinkList>
      </RemoteSection>
      <p class="text-muted-foreground text-xs">
        Work on your machines is encrypted between them and this browser. ADEA passes it on and
        cannot read it.
      </p>
    </RemotePage>
  )
}

/** In the app only. The phone asks the person, so a tap here may change nothing. */
function AppLockSection() {
  const [read] = createAsyncResource(readAppLock)
  const [changed, setChanged] = createSignal<AppLockState>()
  const [busy, setBusy] = createSignal(false)
  const state = () => changed() ?? read.latest

  async function change(enabled: boolean) {
    if (busy()) return
    setBusy(true)
    try {
      const next = await setAppLock(enabled)
      setChanged(next)
    } catch {
      notifyError("Couldn't change the app lock", { key: 'app-lock' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <Show when={state()}>
      {(lock) => (
        <RemoteSection title="On this phone">
          <ItemGroup listLabel="On this phone">
            <ItemGroupEntry
              size="lg"
              trailing={
                <Toggle
                  checked={lock().enabled}
                  disabled={busy() || !lock().available}
                  onChange={(enabled: boolean) => void change(enabled)}
                  aria-label="App lock"
                  children={false}
                />
              }
            >
              <ItemTitle>App lock</ItemTitle>
              <ItemDescription>{appLockDetail(lock())}</ItemDescription>
            </ItemGroupEntry>
          </ItemGroup>
        </RemoteSection>
      )}
    </Show>
  )
}

/** One browser or app. Another one signs out in two taps, on the same button. */
function SignInRow(props: { entry: SignIn; onDone: () => void }) {
  const action = useAction('Could not sign it out. Try again.', 'remote-sign-out-device')
  const [asked, setAsked] = createSignal(false)
  const name = () => signInName(props.entry.userAgent)
  const active = () => seenAgo(props.entry.lastActiveAt ?? null)
  return (
    <ItemGroupEntry
      variant="outline"
      size="lg"
      media={
        <Show when={name().mobile} fallback={<Laptop aria-hidden="true" />}>
          <Smartphone aria-hidden="true" />
        </Show>
      }
      trailing={
        <Show
          when={!props.entry.current}
          fallback={<StatusChip tone="success" label="This device" />}
        >
          <Button
            type="button"
            variant={asked() ? 'destructive' : 'outline'}
            size="sm"
            touchTarget="comfortable"
            aria-label={asked() ? `Confirm: sign out ${name().label}` : `Sign out ${name().label}`}
            disabled={action.busy()}
            onBlur={() => setAsked(false)}
            onClick={() => {
              if (!asked()) {
                setAsked(true)
                return
              }
              void action.run(async () => {
                await signOutDevice(props.entry.id)
                props.onDone()
              })
            }}
          >
            {asked() ? 'Sign out now' : 'Sign out'}
          </Button>
        </Show>
      }
    >
      <ItemTitle>{name().label}</ItemTitle>
      <Show when={active()}>{(ago) => <ItemDescription>Active {ago()}</ItemDescription>}</Show>
    </ItemGroupEntry>
  )
}
