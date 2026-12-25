import { createEffect, createSignal, For, onSettled, Show } from 'solid-js'
import { SlidersHorizontal } from '@lucide/solid'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { homeGreeting } from '@adea-ai/workspace-ui/home-settings'

import { createAsyncResource } from '@adea-ai/state/async-resource'
import { isOffline } from '../../lib/offline/status'
import {
  readRemoteHomeLayout,
  writeRemoteHomeLayout,
  type RemoteHomeForm,
  type RemoteHomeLayout,
} from '../../lib/remote-home-layout'
import { seenAgo } from '../../lib/remote-machines'
import { readRemoteProfile } from '../../lib/remote-profile'
import { HOME_GRID, HomeCustomize } from './home/home-customize'
import { createHomeReadings } from './home/home-readings'
import { HomeWidget } from './home/home-widgets'
import { RefreshButton } from './remote-machines-view'
import { RemotePage } from './shell/remote-page'
import { useRemoteShell } from './shell/remote-shell-context'

/** The shell's own step from a phone to a wider window. */
const WIDE = '(min-width: 768px)'

/**
 * Home (adea#424): what goes on across every workspace, as widgets the person arranges. Each one
 * reads the canonical record and leads to the page that owns it. A phone and a wide window keep
 * their own arrangement.
 */
export function HomePage() {
  const home = createHomeReadings()
  const { setNavBadge } = useRemoteShell()
  const [profile] = createAsyncResource(readRemoteProfile)
  const [customizing, setCustomizing] = createSignal(false)

  const media = window.matchMedia(WIDE)
  const [form, setForm] = createSignal<RemoteHomeForm>(media.matches ? 'wide' : 'phone')
  const [layout, setLayout] = createSignal<RemoteHomeLayout>(
    readRemoteHomeLayout(media.matches ? 'wide' : 'phone')
  )
  onSettled(() => {
    const change = () => {
      const next = media.matches ? 'wide' : 'phone'
      setForm(next)
      setLayout(readRemoteHomeLayout(next))
    }
    media.addEventListener('change', change)
    return () => media.removeEventListener('change', change)
  })
  const arrange = (next: RemoteHomeLayout) => {
    setLayout(next)
    writeRemoteHomeLayout(form(), next)
  }

  // The frame marks Home for waiting tasks itself; approvals are read only here.
  createEffect(
    () => (home.approvals.value()?.approvals.length ?? 0) > 0,
    (on) => {
      setNavBadge('home', on)
    }
  )
  createNoticeToast(
    () => {
      const paired = home.machines.value()?.filter(({ state }) => state !== 'revoked')
      return paired?.length && !isOffline() && !paired.some(({ state }) => state === 'online')
        ? 'No machine is online'
        : undefined
    },
    {
      key: 'remote-no-machine-online',
      tone: 'warning',
      description: 'Agents pick up when one wakes.',
    }
  )

  const firstName = () => profile.latest?.displayName?.trim().split(/\s+/)[0]
  const greeting = () =>
    [homeGreeting(new Date(home.now())), firstName()].filter(Boolean).join(', ')
  /** How current the page is, and what is missing from it. */
  const freshness = () => {
    const at = home.readAt()
    if (at === undefined) return home.stale() ? 'Can’t reach ADEA' : 'Reading your workspaces'
    const missing = home.tasks.value()?.failed.map(({ name }) => name) ?? []
    return [
      `Updated ${seenAgo(new Date(at).toISOString(), Math.max(at, home.now()))}`,
      home.stale() ? 'some of it is not up to date' : undefined,
      missing.length ? `${missing.join(', ')} did not answer` : undefined,
    ]
      .filter(Boolean)
      .join(' · ')
  }

  return (
    <RemotePage title={customizing() ? 'Customize Home' : 'Home'} wide>
      <Show
        when={!home.signedOut()}
        fallback={
          <EmptyState
            announceAs="alert"
            title="Signed out"
            detail="Sign in again to see your Home."
            actionLabel="Sign in"
            action={() => window.location.assign('/auth/sign-in?returnTo=%2Fhome')}
          />
        }
      >
        <div class="mb-4 flex items-center gap-2">
          <div class="flex min-w-0 flex-1 flex-col">
            <h2 class="truncate text-xl font-semibold">{greeting()}</h2>
            <p class="text-muted-foreground truncate text-sm">{freshness()}</p>
          </div>
          <Show
            when={!customizing()}
            fallback={
              <Button size="md" touchTarget="comfortable" onClick={() => setCustomizing(false)}>
                Done
              </Button>
            }
          >
            <RefreshButton busy={home.busy()} onRefresh={home.refresh} />
          </Show>
        </div>
        <Show
          when={!customizing()}
          fallback={<HomeCustomize layout={layout()} onChange={arrange} />}
        >
          <ul aria-label="Home" class={HOME_GRID}>
            <For each={layout()} keyed={(placed) => placed.id}>
              {(placed) => (
                <li class={cn('min-w-0', { 'col-span-2': placed().size === 'full' })}>
                  <HomeWidget id={placed().id} size={placed().size} home={home} />
                </li>
              )}
            </For>
          </ul>
          <Button
            variant="outline"
            size="lg"
            touchTarget="comfortable"
            class="mt-4 self-center"
            onClick={() => setCustomizing(true)}
          >
            <SlidersHorizontal aria-hidden="true" />
            Customize
          </Button>
        </Show>
      </Show>
    </RemotePage>
  )
}
