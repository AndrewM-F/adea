/*
 * The files staged in a Roam composer: one chip each, with its progress, why it failed, and a way
 * to try again or take it off. It draws nothing while no file is staged.
 */
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Attachment, AttachmentList } from '@adea-ai/ui/components/ui/attachment'
import { RotateCw } from '@lucide/solid'
import { For, Show } from 'solid-js'

import { keyedRows } from '../keyed-rows'
import type { RoamAttachments } from './attachments'

export function RoamAttachmentRow(props: { attachments: RoamAttachments }) {
  const rows = keyedRows(
    () => props.attachments.items(),
    (item) => item.id
  )
  return (
    <Show when={props.attachments.items().length > 0}>
      <AttachmentList aria-label="Attached files">
        <For each={rows()}>
          {(row) => (
            <li class="flex max-w-full min-w-0 items-center gap-1" data-roam-attachment>
              <Attachment
                name={row.item().name}
                size={row.item().size}
                kind={row.item().image ? 'image' : 'other'}
                status={
                  row.item().status === 'failed'
                    ? 'error'
                    : row.item().status === 'uploading'
                      ? 'uploading'
                      : 'ready'
                }
                progress={row.item().progress}
                statusLabel={row.item().reason}
                onRemove={() => props.attachments.remove(row.item().id)}
              />
              <Show when={row.item().status === 'failed' && row.item().retryable}>
                <ActionButton
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`Try ${row.item().name} again`}
                  tooltip="Try again"
                  onClick={() => props.attachments.retry(row.item().id)}
                >
                  <RotateCw aria-hidden="true" />
                </ActionButton>
              </Show>
            </li>
          )}
        </For>
      </AttachmentList>
    </Show>
  )
}
