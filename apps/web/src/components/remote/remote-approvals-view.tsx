import { createAsyncResource } from '@adea-ai/state/async-resource'
import { createMemo, createSignal, Match, Show, Switch } from 'solid-js'
import { type JSX } from '@solidjs/web'
import { ShieldCheck } from '@lucide/solid'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { ItemDescription, ItemGroupEntry, ItemTitle } from '@adea-ai/ui/components/ui/item'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import {
  leadApprovalClosed,
  leadApprovalErrorMessage,
} from '@adea-ai/workspace-ui/lead-approval-decision'

import {
  decideRemoteApproval,
  loadRemoteApprovals,
  RemoteOfflineError,
  type RemoteApproval,
  type RemoteApprovals,
} from '../../lib/remote-approvals'
import { onNoticeArrived } from '../../lib/push/arrived'
import { pollWhileVisible } from '../../lib/remote-dev-watch'
import { RemoteSignedOutError } from '../../lib/remote-machines'

const APPROVALS_REFRESH_MS = 60_000

/** The account's pending approvals, kept fresh while the page is on screen. */
export function useRemoteApprovals() {
  const [approvals, { refetch }] = createAsyncResource(loadRemoteApprovals)
  pollWhileVisible(refetch, () => approvals.loading, APPROVALS_REFRESH_MS)
  onNoticeArrived(refetch)
  // Why the list on screen is not confirmed: the last read's failure, until one succeeds.
  const problem = createMemo<unknown>(
    (last) => approvals.error ?? (approvals.state === 'ready' ? undefined : last)
  )
  return { approvals, problem, refetch }
}

/** A request's own key: a list read again keeps its row, with a decision under way in it. */
export const remoteApprovalKey = (approval: RemoteApproval) =>
  `${approval.workspaceId}:${approval.dispatchId}:${approval.approvalId}`

/**
 * One request in an `ItemGroup`: what the agent wants to do, where, and Approve or Deny. The
 * machine checks the decision on its own; a refusal keeps the row and says why. An `old` request,
 * which the last read could not confirm, takes no answer.
 */
export function ApprovalRow(props: {
  approval: RemoteApproval
  /** The read that listed it: an unchanged request keeps its row, so only this tells reads apart. */
  read?: RemoteApprovals
  old?: boolean
  onDecided: () => void
}) {
  const [busy, setBusy] = createSignal<'approve' | 'deny'>()
  // Decided stays decided until the list is read again, which leaves the request out. One that is
  // still listed then can be answered again.
  const listing = () => props.read ?? props.approval
  const [decided, setDecided] = createSignal<RemoteApprovals | RemoteApproval>()
  const closed = () => busy() !== undefined || decided() === listing()
  const [failure, setFailure] = createSignal<string>()
  createNoticeToast(failure, { key: `remote-approval-${remoteApprovalKey(props.approval)}` })
  const decide = async (decision: 'approve' | 'deny') => {
    if (closed()) return
    const { approval } = props
    setBusy(decision)
    setFailure(undefined)
    try {
      await decideRemoteApproval(approval, decision)
      setDecided(() => listing())
      setBusy(undefined)
      props.onDecided()
    } catch (error) {
      setFailure(leadApprovalErrorMessage(error))
      // Answered on another device, or out of time: it goes with the next read too.
      if (leadApprovalClosed(error)) props.onDecided()
      else setBusy(undefined)
    }
  }
  return (
    <ItemGroupEntry
      variant="outline"
      size="lg"
      stackTrailing
      media={<ShieldCheck aria-hidden="true" />}
      trailing={
        <Show when={!props.old}>
          <Button
            variant="outline"
            size="sm"
            touchTarget="comfortable"
            disabled={closed()}
            aria-label={`Deny: ${props.approval.prompt.slice(0, 80)}`}
            onClick={() => void decide('deny')}
          >
            Deny
          </Button>
          <Button
            variant="default"
            size="sm"
            touchTarget="comfortable"
            disabled={closed()}
            aria-label={`Approve: ${props.approval.prompt.slice(0, 80)}`}
            onClick={() => void decide('approve')}
          >
            Approve
          </Button>
        </Show>
      }
    >
      <ItemTitle>Allow this?</ItemTitle>
      {/* The whole request, however long: nobody should approve what they could not read. */}
      <p class="text-sm wrap-anywhere">{props.approval.prompt}</p>
      <ItemDescription>
        {props.approval.channelTitle} · {props.approval.workspaceName}
      </ItemDescription>
    </ItemGroupEntry>
  )
}

/**
 * Loading, signed-out and failure states shared by every page that lists approvals. Renders
 * `children` once the read finished, empty or not, so each page words its own empty state. When a
 * later read fails, what the last one found stays, with a toast; `old` says so to `children`.
 */
export function ApprovalsState(props: {
  approvals: ReturnType<typeof useRemoteApprovals>['approvals']
  problem: () => unknown
  refetch: () => void
  /** Reads the latest result; an accessor, so a refresh updates what is shown. */
  children: (read: () => RemoteApprovals, old: () => boolean) => JSX.Element
}) {
  const replaced = () =>
    props.problem() instanceof RemoteSignedOutError || props.problem() instanceof RemoteOfflineError
  const old = () => props.problem() !== undefined
  /** An old read that found nothing says nothing about now. */
  const kept = () => {
    const read = props.approvals.latest
    return Boolean(
      read?.approvals.length || read?.workspaces.some(({ access }) => access === 'needs_approval')
    )
  }
  createNoticeToast(
    () => old() && !replaced() && kept() && 'Couldn’t refresh approvals. Try again to answer them.',
    { key: 'remote-approvals-read' }
  )
  return (
    <Switch>
      <Match when={props.problem() instanceof RemoteSignedOutError}>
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
      <Match when={props.problem() instanceof RemoteOfflineError}>
        <EmptyState
          title="You're offline"
          detail="Approvals show here once you're back."
          actionLabel="Try again"
          action={() => props.refetch()}
        />
      </Match>
      <Match when={props.approvals.loading && !props.approvals.latest}>
        <LoadingSkeleton label="Loading approvals" shape="cards" count={2} />
      </Match>
      <Match when={old() && !kept()}>
        <EmptyState
          announceAs="alert"
          title="Can't load approvals"
          detail="Check your connection and try again."
          actionLabel="Try again"
          action={() => props.refetch()}
        />
      </Match>
      <Match when={props.approvals.latest}>{(read) => props.children(read, old)}</Match>
    </Switch>
  )
}
