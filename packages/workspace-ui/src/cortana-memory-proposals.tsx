import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Item } from '@adea-ai/ui/components/ui/item'
import { createSignal, For, onSettled, Show } from 'solid-js'
import {
  cortanaProposalStatusCopy,
  proposalsNeedingOwner,
  type CortanaProposalView,
} from './cortana-add-on'
import { firstPress } from './first-press'
import { keepFocus } from './keep-focus'
import { keyedRows } from './keyed-rows'

export type CortanaMemoryProposalsProps = Readonly<{
  proposals: readonly CortanaProposalView[]
  /** The workspace owner decides; everyone else sees the queue read-only. */
  canDecide: boolean
  onDecide?: (view: CortanaProposalView, decision: 'approved' | 'rejected') => Promise<unknown>
  /** Ask Cortana whether a parked write landed. Never re-applies on its own. */
  onReconcile?: (view: CortanaProposalView) => Promise<unknown>
}>

/**
 * Memories agents proposed for Cortana, waiting on the owner. Approve saves
 * the exact text shown; Reject drops it. A save that didn't confirm stays
 * parked until Cortana says whether it landed.
 *
 * Placement: the Agent view's approval area (Agent view thread), shown only
 * while the Cortana add-on is active.
 */
export function CortanaMemoryProposals(props: CortanaMemoryProposalsProps) {
  const [busy, setBusy] = createSignal<string>()
  const [failure, setFailure] = createSignal<string>()
  createNoticeToast(() => failure() && 'That did not work. Nothing changed. Try again.', {
    key: 'cortana-memory-proposal-failed',
  })
  const run = async (id: string, action: () => Promise<unknown>) => {
    if (busy()) return
    setBusy(id)
    setFailure(undefined)
    try {
      await action()
    } catch {
      setFailure(id)
    } finally {
      setBusy(undefined)
    }
  }
  // Rows are keyed by proposal: a refresh that changes one proposal redraws only its row.
  const items = keyedRows(
    () => proposalsNeedingOwner(props.proposals),
    (view) => view.record.proposal.proposal_id,
    (previous, next) => JSON.stringify(previous) === JSON.stringify(next)
  )
  // A decided proposal's row goes with its buttons; the next proposal, or the panel, takes the focus.
  let region!: HTMLElement
  onSettled(() =>
    keepFocus(
      region,
      () =>
        region.querySelector('button') ?? region.parentElement?.closest<HTMLElement>('[tabindex]')
    )
  )
  return (
    <div
      ref={(element) => {
        region = element
      }}
      class="contents"
    >
      <Show when={items().length > 0}>
        <section
          aria-label="Memories to review"
          class="flex flex-col gap-2 border-b border-border pb-3"
        >
          <h3 class="text-sm font-medium">Memories to review</h3>
          <ul class="flex flex-col gap-2">
            <For each={items()}>
              {(row) => {
                const view = row.item
                const proposal = () => view().record.proposal
                const id = row.key
                const state = () => view().record.state.state
                return (
                  <li>
                    <Item variant="outline" size="sm" class="items-start">
                      <div class="flex min-w-0 flex-col gap-1.5">
                        <p class="truncate text-sm font-medium" title={proposal().title}>
                          {proposal().title}
                        </p>
                        <p class="text-sm wrap-anywhere">{proposal().content}</p>
                        <Show when={props.canDecide}>
                          <p class="text-muted-foreground text-xs">
                            {cortanaProposalStatusCopy(state())}
                          </p>
                        </Show>
                        <Show
                          when={props.canDecide}
                          fallback={
                            <p class="text-muted-foreground text-xs">
                              Waiting for the workspace owner.
                            </p>
                          }
                        >
                          <Show when={state() === 'pending_approval' && props.onDecide}>
                            {(decide) => (
                              <div class="flex gap-2">
                                <Button
                                  size="sm"
                                  aria-disabled={busy() === undefined ? undefined : 'true'}
                                  aria-label={`Save memory: ${proposal().title}`}
                                  onClick={firstPress(
                                    () => void run(id, () => decide()(view(), 'approved'))
                                  )}
                                >
                                  Save
                                </Button>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  aria-disabled={busy() === undefined ? undefined : 'true'}
                                  aria-label={`Reject memory: ${proposal().title}`}
                                  onClick={firstPress(
                                    () => void run(id, () => decide()(view(), 'rejected'))
                                  )}
                                >
                                  Reject
                                </Button>
                              </div>
                            )}
                          </Show>
                          <Show when={state() === 'reconciliation_required' && props.onReconcile}>
                            {(reconcile) => (
                              <Button
                                size="sm"
                                variant="outline"
                                aria-disabled={busy() === undefined ? undefined : 'true'}
                                aria-label={`Check whether it saved: ${proposal().title}`}
                                onClick={() => void run(id, () => reconcile()(view()))}
                              >
                                Check whether it saved
                              </Button>
                            )}
                          </Show>
                        </Show>
                      </div>
                    </Item>
                  </li>
                )
              }}
            </For>
          </ul>
        </section>
      </Show>
    </div>
  )
}
