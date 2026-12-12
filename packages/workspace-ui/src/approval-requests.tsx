import { Alert, AlertAction, AlertDescription } from '@adea-ai/ui/components/ui/alert'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Item } from '@adea-ai/ui/components/ui/item'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { createEffect, createSignal, For, Show } from 'solid-js'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'

import { keyedRows } from './keyed-rows'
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
  /** `content` reads history only; `commands` also drives Octy. */
  access?: 'commands' | 'content'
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
    access: request.access,
  }
}

const requestLine = (request: ApprovalRequest) =>
  request.kind === 'control'
    ? `${request.name} wants to control this computer.`
    : request.kind === 'machine'
      ? `Another of your machines, ${request.name}, wants to join this computer's keyring.`
      : request.kind === 'session'
        ? `${request.name} wants to use Octy on this computer.`
        : request.conversation
          ? `${request.name} wants to read ${request.conversation}.`
          : `${request.name} wants to read this conversation.`

/**
 * The Requests section at the top of Agent view's Threads sidebar. Only the
 * main machine shows it; approving shares a key end to end, so each row shows
 * the code to compare first. A decision that fails keeps the row and says so.
 */
export function ApprovalRequests(props: {
  requests: readonly ApprovalRequest[]
  onApprove: (requestId: string) => Promise<unknown>
  onDeny: (requestId: string) => Promise<unknown>
}) {
  const [busy, setBusy] = createSignal<string>()
  const [failed, setFailed] = createSignal<string>()
  // Rows are keyed by request: a new request leaves the others' rows (and focus in them) alone.
  const rows = keyedRows(
    () => props.requests,
    (request) => request.id,
    (previous, next) => JSON.stringify(previous) === JSON.stringify(next)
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
    <Show when={props.requests.length > 0}>
      <section aria-label="Requests" class="flex flex-col gap-2 border-b border-border pb-3">
        <h3 class="text-sm font-medium">Requests</h3>
        <ul class="flex flex-col gap-2">
          <For each={rows()}>
            {(row) => (
              <li>
                <Item variant="outline" size="sm" class="items-start">
                  <div class="flex min-w-0 flex-col gap-1.5">
                    <p class="text-sm">{requestLine(row.item())}</p>
                    <Show when={row.item().access === 'content'}>
                      <p class="text-muted-foreground text-xs">Read history only.</p>
                    </Show>
                    <Show when={row.item().kind === 'control' && row.item().access === 'commands'}>
                      <p class="text-muted-foreground text-xs">
                        Full access: it can run work on this computer.
                      </p>
                    </Show>
                    <p class="text-muted-foreground text-xs">
                      Approve only if their screen shows{' '}
                      <code class="font-mono text-foreground">{row.item().code}</code>
                    </p>
                    <Show when={failed() === row.key}>
                      <EmptyDescription role="alert">
                        That did not work. Try again.
                      </EmptyDescription>
                    </Show>
                    <div class="flex gap-2">
                      <Button
                        size="sm"
                        disabled={busy() !== undefined}
                        aria-label={`Approve ${row.item().name}`}
                        onClick={() => void decide(row.key, props.onApprove)}
                      >
                        Approve
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy() !== undefined}
                        aria-label={`Deny ${row.item().name}`}
                        onClick={() => void decide(row.key, props.onDeny)}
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
  )
}

/** A request about this machine itself: one to join its keyring, or to control it. */
const machineRequest = (request: ApprovalRequest) =>
  request.kind === 'machine' || request.kind === 'control'

/** Prompts once for each newly observed machine request; dismissal leaves it in settings. */
export function MachineApprovalPrompt(props: Parameters<typeof ApprovalRequests>[0]) {
  const [open, setOpen] = createSignal(false)
  const seen = new Set<string>()
  createEffect(
    () => props.requests,
    (requests) => {
      const machines = requests.filter(machineRequest)
      const fresh = machines.some((request) => !seen.has(request.id))
      for (const request of machines) seen.add(request.id)
      if (fresh) setOpen(true)
      else if (machines.length === 0) setOpen(false)
    }
  )
  return (
    <ModalDialog
      open={open()}
      onClose={() => setOpen(false)}
      title="Machine access request"
      description="Compare the code on the requesting machine before deciding."
    >
      <ApprovalRequests {...props} requests={props.requests.filter(machineRequest)} />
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
 * with it. The key is per workspace, so this sits above every thread rather than in one
 * conversation. Asking and comparing codes happen in Settings, where the session lives.
 */
export function ApprovalPending(props: {
  state: Exclude<RelayAccessState, 'approved'>
  onReview?: () => void
}) {
  return (
    <Alert variant="info" role="status" aria-label="History access">
      <AlertDescription>{ACCESS_COPY[props.state]}</AlertDescription>
      <Show when={props.onReview}>
        {(review) => (
          <AlertAction>
            <Button size="xs" variant="outline" onClick={() => review()()}>
              {props.state === 'confirm_primary' ? 'Compare codes' : 'Ask in Settings'}
            </Button>
          </AlertAction>
        )}
      </Show>
    </Alert>
  )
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

/** The spend alert above Threads: amount and limit, with a way to dismiss until the next report. */
export function SpendAlertBanner(props: { notice: SpendAlertNotice; onDismiss: () => void }) {
  return (
    <Alert variant="warning" role="status" aria-label="Spend alert">
      <AlertDescription>{spendAlertMessage(props.notice)}</AlertDescription>
      <AlertAction>
        <Button size="xs" variant="outline" onClick={() => props.onDismiss()}>
          Dismiss
        </Button>
      </AlertAction>
    </Alert>
  )
}
