import { createAsyncResource } from '../../lib/async-resource'
import { createSignal, For, Match, Show, Switch } from 'solid-js'
import { type JSX } from '@solidjs/web'
import { ShieldCheck } from '@lucide/solid'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { ItemDescription, ItemGroupEntry, ItemTitle } from '@adea-ai/ui/components/ui/item'
import { Skeleton } from '@adea-ai/ui/components/ui/skeleton'
import { leadApprovalErrorMessage } from '@adea-ai/workspace-ui/lead-approval-decision'

import {
  decideRemoteApproval,
  loadRemoteApprovals,
  type RemoteApproval,
  type RemoteApprovals,
} from '../../lib/remote-approvals'
import { RemoteSignedOutError } from '../../lib/remote-machines'

/** The account's pending approvals, read once per page visit. Both Today and Approvals use it. */
export function useRemoteApprovals() {
  const [approvals, { refetch }] = createAsyncResource(loadRemoteApprovals)
  return { approvals, refetch }
}

/**
 * One request in an `ItemGroup`: what the agent wants to do, where, and Approve or Deny. The
 * machine checks the decision on its own; a refusal keeps the row and says why.
 */
export function ApprovalRow(props: { approval: RemoteApproval; onDecided: () => void }) {
  const [busy, setBusy] = createSignal<'approve' | 'deny'>()
  const [failure, setFailure] = createSignal<string>()
  const decide = async (decision: 'approve' | 'deny') => {
    if (busy()) return
    setBusy(decision)
    setFailure(undefined)
    try {
      await decideRemoteApproval(props.approval, decision)
      props.onDecided()
    } catch (error) {
      setFailure(leadApprovalErrorMessage(error))
    } finally {
      setBusy(undefined)
    }
  }
  return (
    <ItemGroupEntry
      variant="outline"
      size="lg"
      stackTrailing
      media={<ShieldCheck aria-hidden="true" />}
      trailing={
        <>
          <Button
            variant="outline"
            size="sm"
            touchTarget="comfortable"
            disabled={busy() !== undefined}
            onClick={() => void decide('deny')}
          >
            Deny
          </Button>
          <Button
            variant="default"
            size="sm"
            touchTarget="comfortable"
            disabled={busy() !== undefined}
            onClick={() => void decide('approve')}
          >
            Approve
          </Button>
        </>
      }
    >
      <ItemTitle class="whitespace-normal">{props.approval.prompt}</ItemTitle>
      <ItemDescription>
        {props.approval.channelTitle} · {props.approval.workspaceName}
      </ItemDescription>
      <Show when={failure()}>
        {(message) => (
          <p role="alert" class="text-destructive text-xs">
            {message()}
          </p>
        )}
      </Show>
    </ItemGroupEntry>
  )
}

/**
 * Loading, signed-out and failure states shared by every page that lists approvals. Renders
 * `children` once the read finished, empty or not, so each page words its own empty state.
 */
export function ApprovalsState(props: {
  approvals: ReturnType<typeof useRemoteApprovals>['approvals']
  refetch: () => void
  /** Reads the latest result; an accessor, so a refresh updates what is shown. */
  children: (read: () => RemoteApprovals) => JSX.Element
}) {
  return (
    <Switch>
      <Match when={props.approvals.error instanceof RemoteSignedOutError}>
        <EmptyState
          announceAs="alert"
          title="Signed out"
          detail="Sign in again to see what needs you."
          actionLabel="Sign in"
          action={() =>
            window.location.assign(
              `/auth/sign-in?returnTo=${encodeURIComponent(window.location.pathname)}`
            )
          }
        />
      </Match>
      <Match when={props.approvals.error}>
        <EmptyState
          announceAs="alert"
          title="Can't load approvals"
          detail="Check your connection and try again."
          actionLabel="Try again"
          action={() => props.refetch()}
        />
      </Match>
      <Match when={props.approvals.loading && !props.approvals.latest}>
        <div class="flex flex-col gap-2" aria-busy="true" aria-label="Loading approvals">
          <For each={[0, 1]}>{() => <Skeleton class="h-20 w-full" />}</For>
        </div>
      </Match>
      <Match when={props.approvals.latest}>{(read) => props.children(read)}</Match>
    </Switch>
  )
}
