import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { createSignal, For, Show } from 'solid-js'

/**
 * One request the person's main machine decides on: a browser or phone asking
 * to drive Octy over the relay, or a member asking for a conversation's history
 * key. The code is the requester's key fingerprint, which the person compares
 * with what the requester's own screen shows before approving.
 */
export type ApprovalRequest = Readonly<{
  id: string
  kind: 'device' | 'member'
  /** Who is asking: a device label or a member's name. */
  name: string
  code: string
  /** The conversation a member asks into; devices ask for the whole machine. */
  conversation?: string
  /** `content` reads history only; `commands` also drives Octy. */
  access?: 'commands' | 'content'
}>

const requestLine = (request: ApprovalRequest) =>
  request.kind === 'device'
    ? `${request.name} wants to use Octy on this machine.`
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
      <section aria-label="Requests" class="workspace-threads__requests">
        <h3 class="text-sm font-medium">Requests</h3>
        <ul>
          <For each={props.requests}>
            {(request) => (
              <li class="workspace-threads__request">
                <p class="text-sm">{requestLine(request)}</p>
                <Show when={request.access === 'content'}>
                  <p class="text-muted-foreground text-xs">Read history only.</p>
                </Show>
                <p class="text-muted-foreground text-xs">
                  Approve only if their screen shows{' '}
                  <code class="font-mono text-foreground">{request.code}</code>
                </p>
                <Show when={failed() === request.id}>
                  <EmptyDescription role="alert">That did not work. Try again.</EmptyDescription>
                </Show>
                <div class="flex gap-2">
                  <Button
                    size="sm"
                    disabled={busy() !== undefined}
                    aria-label={`Approve ${request.name}`}
                    onClick={() => void decide(request.id, props.onApprove)}
                  >
                    Approve
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy() !== undefined}
                    aria-label={`Deny ${request.name}`}
                    onClick={() => void decide(request.id, props.onDeny)}
                  >
                    Deny
                  </Button>
                </div>
              </li>
            )}
          </For>
        </ul>
      </section>
    </Show>
  )
}

/** A member's side while the owner's main machine has not shared the conversation's history yet. */
export function ApprovalPending() {
  return (
    <EmptyDescription role="status">
      Waiting for the owner's device to share history. Messages appear here once it approves.
    </EmptyDescription>
  )
}
