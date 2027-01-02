import { createEffect, For, Show } from 'solid-js'
import { CircleCheck } from '@lucide/solid'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { ItemGroup } from '@adea-ai/ui/components/ui/item'
import { useRouter } from '@tanstack/solid-router'
import { keepFocus } from '@adea-ai/workspace-ui/roam/keep-place'
import { RelaySessionPanel } from '@adea-ai/workspace-ui/relay-session-panel'

import { previousRemotePage } from '../../lib/remote-back'
import { remoteClient } from '../../lib/remote-client'
import {
  ApprovalRow,
  ApprovalsState,
  remoteApprovalKey,
  useRemoteApprovals,
} from './remote-approvals-view'
import { RefreshButton } from './remote-machines-view'
import { RemotePage, RemoteSection } from './shell/remote-page'
import { useRemoteShell } from './shell/remote-shell-context'

/**
 * Approvals (Octy Mobile A1–A3, A6–A8). Every effect a running agent waits on, across the
 * account's workspaces. A workspace whose main machine has not approved this browser shows the
 * request-and-compare-codes panel instead, since decisions cross the relay sealed.
 */
export function ApprovalsPage() {
  const { approvals, problem, refetch } = useRemoteApprovals()
  const { setNavBadge } = useRemoteShell()
  createEffect(
    () => approvals.latest && approvals.latest.approvals.length > 0,
    (waiting) => {
      if (waiting !== undefined) setNavBadge('home', waiting)
    }
  )
  // A task or a conversation sends people here to approve this browser: the way back is there.
  const from = previousRemotePage(useRouter().history.location.state)
  return (
    <RemotePage
      title="Approvals"
      back={from ?? '/home'}
      actions={<RefreshButton busy={approvals.loading} onRefresh={() => void refetch()} />}
    >
      <ApprovalsState approvals={approvals} problem={problem} refetch={() => void refetch()}>
        {(read, old) => {
          const waiting = () =>
            read().workspaces.filter((workspace) => workspace.access === 'needs_approval')
          const connected = () =>
            read().workspaces.some((workspace) => workspace.access === 'connected')
          return (
            <div ref={keepFocus} class="contents">
              <Show when={read().approvals.length > 0}>
                <RemoteSection title="Waiting" count={read().approvals.length}>
                  <ItemGroup listLabel="Waiting for approval">
                    <For each={read().approvals} keyed={remoteApprovalKey}>
                      {(approval) => (
                        <ApprovalRow
                          approval={approval()}
                          read={read()}
                          old={old()}
                          onDecided={() => void refetch()}
                        />
                      )}
                    </For>
                  </ItemGroup>
                </RemoteSection>
              </Show>
              <Show when={read().approvals.length === 0 && !old() && connected() && read().unread}>
                <EmptyState
                  announceAs="alert"
                  title="Can’t load every approval"
                  detail="A machine did not answer. Something may be waiting for you there."
                  actionLabel="Try again"
                  action={() => void refetch()}
                />
              </Show>
              <Show when={read().approvals.length === 0 && !old() && connected() && !read().unread}>
                <EmptyState
                  icon={<CircleCheck aria-hidden="true" />}
                  title="All caught up"
                  detail="Nothing is waiting on you."
                />
              </Show>
              <Show when={!connected() && waiting().length === 0}>
                <EmptyState
                  title="No machine is online"
                  detail="Requests show here when one wakes."
                />
              </Show>
              <For each={waiting()} keyed={(workspace) => workspace.workspaceId}>
                {(workspace) => (
                  <div class="-mt-5 mb-1 *:px-0 **:data-[slot=settings-row-label]:shrink">
                    <RelaySessionPanel
                      client={remoteClient()}
                      workspaceId={workspace().workspaceId}
                      title={workspace().workspaceName}
                    />
                  </div>
                )}
              </For>
            </div>
          )
        }}
      </ApprovalsState>
    </RemotePage>
  )
}
