/*
 * The Send review dialog (#395): shows exactly what will be sent and to which
 * session before anything leaves the pane. Its own module, so the pane loads
 * it only when a review is about to be sent.
 */
import { Show } from 'solid-js'
import { type JSX } from '@solidjs/web'
import { FileText, Send } from '@lucide/solid'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { ScrollArea } from '@adea-ai/ui/components/ui/scroll-area'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'

import type { ComposedReview, ReviewTarget } from './review-notes-model'

/** Shows exactly what will be sent and to whom before anything leaves the pane. */
export function ReviewSendDialog(props: {
  open: boolean
  target?: ReviewTarget
  composed?: ComposedReview
  sending: boolean
  onSend(): void
  onClose(): void
}): JSX.Element {
  const ok = () => (props.composed?.ok ? props.composed : undefined)
  return (
    <ModalDialog
      open={props.open}
      onClose={() => props.onClose()}
      title={props.target ? `Send review to ${props.target.title}` : 'Send review'}
      size="fit"
      footer={
        <div class="dev-sc__review-actions">
          <Button type="button" variant="ghost" onClick={() => props.onClose()}>
            Cancel
          </Button>
          <ActionButton
            type="button"
            busy={props.sending}
            busyLabel="Sending review"
            disabled={!ok() || !props.target || props.sending}
            onClick={() => props.onSend()}
          >
            <Send aria-hidden="true" />
            Send
          </ActionButton>
        </div>
      }
    >
      <div class="dev-sc__review-dialog">
        <Show
          when={ok()}
          fallback={
            <p class="dev-sc__review-notice">
              {props.composed && !props.composed.ok && props.composed.reason === 'too_long'
                ? 'These notes are too long for one message. Remove or shorten some, then try again.'
                : 'No note is ready to send. Stale notes must be edited, kept as file notes or removed.'}
            </p>
          }
        >
          {(composed) => (
            <>
              <p class="dev-sc__review-caption">
                <FileText aria-hidden="true" class="size-3.5" />
                {`${composed().sent.length} ${composed().sent.length === 1 ? 'note' : 'notes'}, ${composed().bytes.toLocaleString()} bytes, queued as one follow-up for this session only.`}
              </p>
              <Show when={composed().skipped > 0}>
                <p class="dev-sc__review-caption">
                  {`${composed().skipped} stale or unchecked ${composed().skipped === 1 ? 'note stays' : 'notes stay'} in the draft.`}
                </p>
              </Show>
              <Show when={composed().excerptsDropped > 0}>
                <p class="dev-sc__review-caption">
                  {`${composed().excerptsDropped} ${composed().excerptsDropped === 1 ? 'excerpt was' : 'excerpts were'} left out so the message fits.`}
                </p>
              </Show>
              <ScrollArea
                orientation="both"
                class="max-h-80"
                role="region"
                aria-label="Review message"
              >
                <pre class="dev-sc__review-preview">{composed().text}</pre>
              </ScrollArea>
            </>
          )}
        </Show>
      </div>
    </ModalDialog>
  )
}
