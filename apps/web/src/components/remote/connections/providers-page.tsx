import { createSignal, For, Match, Switch } from 'solid-js'
import { useNavigate } from '@tanstack/solid-router'
import type { ApiModelConnection } from '@adea-ai/api-client/model-connections'
import { providerName } from '@adea-ai/types/model-providers'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import {
  ItemDescription,
  ItemGroup,
  ItemGroupEntry,
  ItemTitle,
} from '@adea-ai/ui/components/ui/item'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'

import { createAsyncResource } from '@adea-ai/state/async-resource'
import { onReconnect } from '../../../lib/offline/refetch'
import { remoteClient } from '../../../lib/remote-client'
import { loadRemoteWorkspaces, type RemoteWorkspace } from '../../../lib/remote-connections'
import { RemoteSignedOutError } from '../../../lib/remote-machines'
import { connectRemoteWorkspace } from '../../../lib/remote-relay'
import { RemotePage } from '../shell/remote-page'
import { SignedOut } from '../signed-out'
import { WorkspaceChoice } from './workspace-choice'

/**
 * The accounts a workspace's models run on, as its machine reports them over the encrypted relay.
 * The keys stay on that machine and only its own window adds or changes one, so this page shows
 * what is there and whether it works.
 */
export function ProvidersPage() {
  const [workspaces, { refetch }] = createAsyncResource(loadRemoteWorkspaces)
  onReconnect(refetch)
  const [chosen, setChosen] = createSignal<string>()
  const workspace = () =>
    workspaces.latest?.find((entry) => entry.id === chosen()) ?? workspaces.latest?.[0]
  return (
    <RemotePage title="Provider accounts" back="/connections">
      <Switch>
        <Match when={workspaces.error instanceof RemoteSignedOutError}>
          <SignedOut detail="Sign in again to see your provider accounts." />
        </Match>
        <Match when={workspaces.error && !workspaces.latest}>
          <EmptyState
            announceAs="alert"
            title="Could not load your workspaces"
            detail="Check your connection."
            actionLabel="Try again"
            action={() => refetch()}
          />
        </Match>
        <Match when={!workspaces.latest}>
          <LoadingSkeleton label="Loading provider accounts" count={3} />
        </Match>
        <Match when={workspace()} keyed>
          {(current) => (
            <>
              <WorkspaceChoice
                workspaces={workspaces.latest ?? []}
                value={current.id}
                onChange={setChosen}
              />
              <Providers workspace={current} />
            </>
          )}
        </Match>
      </Switch>
    </RemotePage>
  )
}

function Providers(props: { workspace: RemoteWorkspace }) {
  const navigate = useNavigate()
  const [read, { refetch }] = createAsyncResource(async () => {
    const { id, canManage } = props.workspace
    const access = await connectRemoteWorkspace({ id, canDelete: canManage })
    if (access !== 'connected') return { access, accounts: [] }
    const { connections } = await remoteClient().listModelConnections(id)
    return { access, accounts: connections.filter((entry) => entry.status === 'active') }
  })
  onReconnect(refetch)
  return (
    <Switch>
      <Match when={read.latest?.access === 'needs_approval'}>
        <EmptyState
          title="Pair this device first"
          detail="Your provider accounts stay on your machine. Pair to see them."
          actionLabel="Pair"
          action={() =>
            void navigate({ to: '/machines/pair', search: { workspace: props.workspace.id } })
          }
        />
      </Match>
      <Match when={read.error || read.latest?.access === 'no_machine'}>
        <EmptyState
          title="No machine is answering"
          detail="Your provider accounts stay on your machine. Open ADEA there, then try again."
          actionLabel="Try again"
          action={() => refetch()}
        />
      </Match>
      <Match when={!read.latest}>
        <LoadingSkeleton label="Asking your machine" count={3} />
      </Match>
      <Match when={read.latest?.accounts.length === 0}>
        <EmptyState
          title="No provider accounts"
          detail="Add a key or sign in to a provider in ADEA on your computer, in Settings and Providers."
        />
      </Match>
      <Match when={read.latest}>
        {(found) => (
          <>
            <ItemGroup listLabel="Provider accounts">
              <For each={found().accounts}>
                {(account) => (
                  <ItemGroupEntry
                    variant="outline"
                    size="lg"
                    trailing={<StatusChip {...accountState(account)} />}
                  >
                    <ItemTitle>{providerName(account.provider)}</ItemTitle>
                    <ItemDescription>{accountDetail(account)}</ItemDescription>
                  </ItemGroupEntry>
                )}
              </For>
            </ItemGroup>
            <p class="text-muted-foreground mt-4 text-xs">
              Keys and sign-ins are added and changed in ADEA on your computer.
            </p>
          </>
        )}
      </Match>
    </Switch>
  )
}

const AUTH: Readonly<Record<ApiModelConnection['authKind'], string>> = {
  api_key: 'API key',
  provider_subscription: 'Subscription',
  local_runtime: 'On the machine',
}

function accountDetail(account: ApiModelConnection): string {
  const count = account.models.length
  return `${AUTH[account.authKind]} · ${count} ${count === 1 ? 'model' : 'models'}`
}

/** An account works while one of its models can run. */
function accountState(account: ApiModelConnection) {
  return account.models.some((model) => model.readiness.ready)
    ? ({ tone: 'success', label: 'Ready' } as const)
    : ({ tone: 'warning', label: 'Needs setup' } as const)
}
