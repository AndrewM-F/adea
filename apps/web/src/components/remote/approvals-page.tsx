import { For, Show } from 'solid-js'
import { CircleCheck } from '@lucide/solid'
import { Callout, CalloutTitle } from '@adea-ai/ui/components/ui/callout'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { ItemGroup } from '@adea-ai/ui/components/ui/item'
import { RelaySessionPanel } from '@adea-ai/workspace-ui/relay-session-panel'

import { remoteClient } from '../../lib/remote-client'
import { ApprovalRow, ApprovalsState, useRemoteApprovals } from './remote-approvals-view'
import { RefreshButton } from './remote-machines-view'
import { RemotePageHeader, RemoteSection } from './remote-shell'

/**
 * Approvals (Octy Mobile A1–A3, A6–A8). Every effect a running agent waits on, across the
 * account's workspaces. A workspace whose main machine has not approved this browser shows the
 * request-and-compare-codes panel instead, since decisions cross the relay sealed.
 */
export function ApprovalsPage() {
  const { approvals, refetch } = useRemoteApprovals()
  return (
    <>
      <RemotePageHeader
        title="Approvals"
        action={<RefreshButton busy={approvals.loading} onRefresh={() => void refetch()} />}
      />
      <ApprovalsState approvals={approvals} refetch={() => void refetch()}>
        {(read) => {
          const waiting = () =>
            read().workspaces.filter((workspace) => workspace.access === 'needs_approval')
          const connected = () =>
            read().workspaces.some((workspace) => workspace.access === 'connected')
          return (
            <>
              <Show when={read().approvals.length > 0}>
                <RemoteSection title="Waiting" count={read().approvals.length}>
                  <ItemGroup listLabel="Waiting for approval">
                    <For each={read().approvals}>
                      {(approval) => (
                        <ApprovalRow approval={approval} onDecided={() => void refetch()} />
                      )}
                    </For>
                  </ItemGroup>
                </RemoteSection>
              </Show>
              <Show when={read().approvals.length === 0 && connected()}>
                <EmptyState
                  icon={<CircleCheck aria-hidden="true" />}
                  title="All caught up"
                  detail="Nothing is waiting on you."
                />
              </Show>
              <Show when={!connected() && waiting().length === 0}>
                <Callout variant="warning" size="sm" class="mb-6">
                  <CalloutTitle>No machine is online</CalloutTitle>
                  Requests show here when one wakes.
                </Callout>
              </Show>
              <For each={waiting()}>
                {(workspace) => (
                  <div class="-mx-5 -mt-5 mb-1">
                    <RelaySessionPanel
                      client={remoteClient()}
                      workspaceId={workspace.workspaceId}
                      title={workspace.workspaceName}
                    />
                  </div>
                )}
              </For>
            </>
          )
        }}
      </ApprovalsState>
    </>
  )
}
