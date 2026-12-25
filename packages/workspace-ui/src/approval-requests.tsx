import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Item } from '@adea-ai/ui/components/ui/item'
import type { JSX } from '@solidjs/web'
import { createEffect, createSignal, For, onSettled, Show } from 'solid-js'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'

import { keepFocus } from './keep-focus'
import { firstPress } from './first-press'
import { keyedRows } from './keyed-rows'
import { createStandingToast } from './standing-toast'
import type { RelayApprovalRequest, SpendAlertNotice } from './platform'
import type { RelayAccessState } from './relay-access'

/**
 * One request the person's main machine decides on: another of their machines
 * asking to join the keyring, their own browser or phone asking to drive Octy
 * over the relay, or a member asking for a conversation's history key. The code
 * is the requester's key fingerprint, which the person compares with what the
 * requester's own screen shows before approving.
 */
export type ApprovalRequest = Readonly<{
  id: string
  kind: 'machine' | 'session' | 'member' | 'control'
  /** Who is asking: a machine's or session's label, or a member's name. */
  name: string
  code: string
  /** The conversation a member asks into; devices ask for the whole machine. */
  conversation?: string
  /** The member a machine belongs to, when it is not this computer's own person. */
  owner?: string
  /**
   * `content` reads history only; `own` runs work only on the asking member's own computers;
   * `commands` on every one.
   */
  access?: 'commands' | 'own' | 'content'
}>

/**
 * A waiting relay request as a row. Another of the person's machines and their
 * own browser or phone read under their own label; anyone else asks as a member.
 */
export const relayApprovalRequest = (request: RelayApprovalRequest): ApprovalRequest => {
  const kind =
    request.kind === 'control'
      ? 'control'
      : request.kind === 'device'
        ? 'machine'
        : request.isSelf
          ? 'session'
          : 'member'
  return {
    id: request.requestId,
    kind,
    name:
      kind === 'member'
        ? request.memberName
        : kind === 'control' && !request.isSelf
          ? `${request.memberName}'s ${request.label}`
          : request.label,
    code: request.sessionFingerprint,
    ...(kind === 'machine' && !request.isSelf ? { owner: request.memberName } : {}),
    access: request.access,
  }
}

const requestLine = (request: ApprovalRequest) =>
  request.kind === 'control'
    ? `${request.name} wants to control this computer.`
    : request.kind === 'machine'
      ? `${request.owner ? `${request.owner}'s machine` : 'Another of your machines'}, ${request.name}, wants to join this computer's keyring.`
      : request.kind === 'session'
        ? `${request.name} wants to use Octy on this computer.`
        : request.conversation
          ? `${request.name} wants to read ${request.conversation}.`
          : `${request.name} wants to read this conversation.`

/**
 * The Requests section at the top of Agent view's Tasks sidebar. Only the
 * main machine shows it; approving shares a key end to end, so each row shows
 * the code to compare first. A decision that fails keeps the row and says so in a toast.
 */
export function ApprovalRequests(props: {
  requests: readonly ApprovalRequest[]
  onApprove: (requestId: string) => Promise<unknown>
  onDeny: (requestId: string) => Promise<unknown>
}) {
  const [busy, setBusy] = createSignal<string>()
  const [failed, setFailed] = createSignal<string>()
  createNoticeToast(() => failed() && 'That did not work. Try again.', {
    key: 'approval-request-failed',
  })
  // Rows are keyed by request: a new request leaves the others' rows (and focus in them) alone.
  const rows = keyedRows(
    () => props.requests,
    (request) => request.id,
    (previous, next) => JSON.stringify(previous) === JSON.stringify(next)
  )
  // A request that arrives while the panel is open is read out; the ones already there are not.
  const [arrived, setArrived] = createSignal('')
  createEffect(
    () => props.requests,
    (requests, before) => {
      if (!before) return
      const known = new Set(before.map((request) => request.id))
      const next = requests.filter((request) => !known.has(request.id))
      if (next.length > 0) setArrived(next.map(requestLine).join(' '))
      else if (requests.length === 0) setArrived('')
    }
  )
  // A decided request's row goes with its buttons; the next request, or the panel, takes the focus.
  let region!: HTMLElement
  onSettled(() =>
    keepFocus(
      region,
      () =>
        region.querySelector('button') ?? region.parentElement?.closest<HTMLElement>('[tabindex]')
    )
  )
  const decide = async (requestId: string, decision: (id: string) => Promise<unknown>) => {
    if (busy()) return
    setBusy(requestId)
    setFailed(undefined)
    try {
      await decision(requestId)
    } catch {
      setFailed(requestId)
    } finally {
      setBusy(undefined)
    }
  }
  return (
    <div
      ref={(element) => {
        region = element
      }}
      class="contents"
    >
      <p role="status" class="sr-only">
        {arrived()}
      </p>
      <Show when={props.requests.length > 0}>
        <section aria-label="Requests" class="flex flex-col gap-2 border-b border-border pb-3">
          <h3 class="text-sm font-medium">Requests</h3>
          <ul class="flex flex-col gap-2">
            <For each={rows()}>
              {(row) => (
                <li>
                  <Item variant="outline" size="sm" class="items-start">
                    <div class="flex min-w-0 flex-col gap-1.5">
                      <p class="text-sm wrap-anywhere">{requestLine(row.item())}</p>
                      <Show when={row.item().access === 'content'}>
                        <p class="text-muted-foreground text-xs">Read history only.</p>
                      </Show>
                      <Show when={row.item().access === 'own'}>
                        <p class="text-muted-foreground text-xs">
                          {row.item().kind === 'machine'
                            ? 'Runs work only for them.'
                            : 'Runs work only on their own computers.'}
                        </p>
                      </Show>
                      <Show
                        when={row.item().kind === 'control' && row.item().access === 'commands'}
                      >
                        <p class="text-muted-foreground text-xs">
                          Full access: it can run work on this computer.
                        </p>
                      </Show>
                      <p class="text-muted-foreground text-xs">
                        Approve only if their screen shows{' '}
                        <code class="font-mono text-foreground">{row.item().code}</code>
                      </p>
                      <div class="flex flex-wrap gap-2">
                        <Button
                          size="sm"
                          aria-disabled={busy() === undefined ? undefined : 'true'}
                          aria-label={`Approve ${row.item().name}`}
                          onClick={firstPress(() => void decide(row.key, props.onApprove))}
                        >
                          Approve
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-disabled={busy() === undefined ? undefined : 'true'}
                          aria-label={`Deny ${row.item().name}`}
                          onClick={firstPress(() => void decide(row.key, props.onDeny))}
                        >
                          Deny
                        </Button>
                      </div>
                    </div>
                  </Item>
                </li>
              )}
            </For>
          </ul>
        </section>
      </Show>
    </div>
  )
}

/** A request about this machine itself: one to join its keyring, or to control it. */
const machineRequest = (request: ApprovalRequest) =>
  request.kind === 'machine' || request.kind === 'control'

/**
 * What the standing toast says while a request about this machine waits and its dialog is closed,
 * so a request is never left where nobody looks (an Octy turn waits on it: adea "Setup blocked").
 */
export function machineRequestWaitingCopy(requests: readonly ApprovalRequest[]): string | null {
  const waiting = requests.filter(machineRequest)
  if (waiting.length === 0) return null
  if (waiting.length > 1) return 'Machine access requests are waiting for you.'
  const request = waiting[0]!
  return request.kind === 'control'
    ? `${request.name} is waiting for your OK to control this computer.`
    : `${request.name} is waiting to join this computer’s keyring.`
}

/**
 * Opens a dialog once each time a request about this machine starts waiting: another machine joining
 * its keyring, or a controller (Octy, another machine, a browser) asking to control it. Closed
 * while one still waits, a standing toast says so and reopens it, so the request is always in view.
 */
export function MachineApprovalPrompt(props: Parameters<typeof ApprovalRequests>[0]) {
  const [open, setOpen] = createSignal(false)
  // Set when the person closes the dialog with a request still waiting: only then the toast shows.
  const [closed, setClosed] = createSignal(false)
  const show = () => {
    setClosed(false)
    setOpen(true)
  }
  let seen: ReadonlySet<string> = new Set()
  const waiting = () => props.requests.filter(machineRequest)
  createEffect(
    () => props.requests,
    (requests) => {
      const machines = requests.filter(machineRequest)
      const fresh = machines.some((request) => !seen.has(request.id))
      // Only what waits now counts as seen: a request that ran out of time is asked again under the
      // same id, and has to open the dialog again.
      seen = new Set(machines.map((request) => request.id))
      if (fresh) show()
      else if (machines.length === 0) setOpen(false)
    }
  )
  createStandingToast(() => {
    const title = closed() && !open() && machineRequestWaitingCopy(props.requests)
    return title
      ? {
          tone: 'warning',
          title,
          action: () => (
            <Button size="xs" variant="outline" onClick={show}>
              Review
            </Button>
          ),
        }
      : null
  })
  return (
    <ModalDialog
      open={open()}
      onClose={() => {
        setOpen(false)
        setClosed(true)
      }}
      title={
        waiting().every((request) => request.kind === 'control')
          ? 'Control request'
          : 'Machine access request'
      }
      description="Compare the code on the requesting machine before deciding."
    >
      <ApprovalRequests {...props} requests={waiting()} />
    </ModalDialog>
  )
}

const ACCESS_COPY: Record<Exclude<RelayAccessState, 'approved'>, string> = {
  pending: "History opens here once one of the owner's machines approves this browser.",
  confirm_primary: 'Approved. Confirm the code in Settings.',
  revoked: 'This browser was removed. Ask again in Settings.',
}

/**
 * This browser's side while the owner's main machine has not shared the workspace's history key
 * with it. The key is per workspace, so a standing toast says so for the whole workspace rather
 * than in one conversation. Asking and comparing codes happen in Settings, where the session lives.
 */
export function ApprovalPending(props: {
  state: Exclude<RelayAccessState, 'approved'>
  onReview?: () => void
}): JSX.Element {
  // Settings stays the place to ask and compare codes; the toast's button is a shortcut there.
  createStandingToast(() => ({
    tone: 'info',
    title: ACCESS_COPY[props.state],
    ...(props.onReview
      ? {
          action: () => (
            <Button size="xs" variant="outline" onClick={() => props.onReview?.()}>
              {props.state === 'confirm_primary' ? 'Compare codes' : 'Ask in Settings'}
            </Button>
          ),
        }
      : {}),
  }))
  return null
}

const dollars = (microunits: number) =>
  `$${(microunits / 1_000_000).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

/** What the person reads when this machine's spend reaches the alert line. */
export function spendAlertMessage(notice: SpendAlertNotice): string {
  const spent = `Pi has spent ${dollars(notice.spentMicrounits)} on this computer.`
  const limit = dollars(notice.capMicrounits)
  return notice.heldMicrounits > 0
    ? `${spent} Another ${dollars(notice.heldMicrounits)} is set aside for turns still running or not yet settled. New turns stop when spending and set-aside amounts reach the ${limit} limit.`
    : `${spent} New turns stop at the ${limit} limit.`
}

/** The spend alert, as a toast: amount and limit, with a way to dismiss until the next report. */
export function SpendAlertBanner(props: {
  notice: SpendAlertNotice
  onDismiss: () => void
}): JSX.Element {
  createStandingToast(() => ({
    tone: 'warning',
    title: spendAlertMessage(props.notice),
    action: () => (
      <Button size="xs" variant="outline" onClick={() => props.onDismiss()}>
        Dismiss
      </Button>
    ),
  }))
  return null
}
