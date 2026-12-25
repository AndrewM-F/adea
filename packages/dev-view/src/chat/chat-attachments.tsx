import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  Show,
  type Accessor,
} from 'solid-js'
import { dismissNotice, notify, notifyError } from '@adea-ai/app-ui/lib/notify'
import { type JSX } from '@solidjs/web'
import { Attachment, AttachmentList } from '@adea-ai/ui/components/ui/attachment'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Paperclip } from '@lucide/solid'

import {
  ATTACHMENT_EXTENSIONS,
  ATTACHMENT_LIMIT_TEXT,
  ATTACHMENT_STORED_TEXT,
  acquireAttachmentTray,
  stageSelection,
  type AttachmentFile,
  type AttachmentIdentity,
  type AttachmentPort,
  type AttachmentTrayView,
} from './model'

/**
 * What the composer needs from a session's attachment tray. The view is a signal so the
 * surface follows the tray rather than anything this component remembers.
 */
export type AttachmentsBinding = Readonly<{
  view: Accessor<AttachmentTrayView>
  /** Why the last chosen file or files could not be attached, in words. */
  notice: Accessor<string | undefined>
  /** Stages the files; resolves with the words for any that could not be attached. */
  pick(files: readonly AttachmentFile[]): Promise<string | undefined>
  retry(id: string): Promise<void>
  remove(id: string): Promise<void>
  dismissNotice(): void
  /**
   * Whether every file still being read or stored now ends up stored, once that is known;
   * `undefined` when there is none to wait for.
   */
  arriving(): Promise<boolean> | undefined
  /** Host ids of the stored files the next message carries. */
  stored(): readonly string[]
  /** Drops files the host accepted with a message from the tray. */
  sent(attachmentIds: readonly string[]): void
}>

/** A view of this session generation's tray, released with the owner. */
export function createAttachmentsBinding(input: {
  port: AttachmentPort
  identity: AttachmentIdentity
}): AttachmentsBinding {
  const { tray, release } = acquireAttachmentTray(input.port, input.identity)
  const [view, setView] = createSignal<AttachmentTrayView>(tray.view())
  const [notice, setNotice] = createSignal<string | undefined>()
  const unsubscribe = tray.subscribe(setView)
  const picking = new Set<Promise<string | undefined>>()
  onCleanup(() => {
    unsubscribe()
    release()
  })
  return {
    view,
    notice,
    async pick(files) {
      const staging = stageSelection(tray, files)
      picking.add(staging)
      const refusal = await staging
      picking.delete(staging)
      setNotice(refusal)
      if (refusal) notifyError(refusal, { key: 'chat-attach-refusal' })
      return refusal
    },
    arriving() {
      const { items } = tray.view()
      if (picking.size === 0 && !items.some(({ state }) => state === 'uploading')) return undefined
      const earlier = new Set(items.flatMap(({ id, state }) => (state === 'uploading' ? [] : [id])))
      return Promise.all(picking).then(async (refusals) => {
        await tray.settled()
        return (
          refusals.every((refusal) => refusal === undefined) &&
          tray.view().items.every(({ id, state }) => earlier.has(id) || state === 'stored')
        )
      })
    },
    retry: tray.retry,
    remove: tray.remove,
    dismissNotice: () => {
      setNotice(undefined)
      dismissNotice('chat-attach-refusal')
    },
    stored: tray.stored,
    sent: tray.sent,
  }
}

/**
 * A pasted image as a file the tray takes: a clipboard image is named `image.png`, which the
 * attachment store would take, but two pastes would share it, so each gets its own number.
 */
export function pastedImage(file: File, index: number): AttachmentFile {
  const extension =
    file.type === 'image/jpeg' ? '.jpg' : file.type === 'image/webp' ? '.webp' : '.png'
  const stamp = new Date().toISOString().slice(11, 19).replaceAll(':', '-')
  return {
    name: `Pasted image ${stamp}${index > 0 ? ` ${index + 1}` : ''}${extension}`,
    size: file.size,
    arrayBuffer: () => file.arrayBuffer(),
  }
}

/** Whether the tray has anything to show above the composer. */
export function attachmentsVisible(binding: AttachmentsBinding | undefined): boolean {
  return binding !== undefined && binding.view().items.length > 0
}

const LIMITS_ID = 'dev-chat-attach-limits'

/**
 * The control that opens the system file chooser. The limits are stated here, before a file is
 * chosen, and again in any refusal.
 */
export function ChatAttachButton(props: {
  binding: AttachmentsBinding
  disabled?: boolean
}): JSX.Element {
  const [picker, setPicker] = createSignal<HTMLInputElement>()
  return (
    <>
      <Input
        ref={setPicker}
        type="file"
        class="sr-only"
        aria-label="Choose files to attach"
        multiple
        accept={[
          ...ATTACHMENT_EXTENSIONS,
          'text/plain',
          'image/png',
          'image/jpeg',
          'image/webp',
        ].join(',')}
        data-chat-attach-input=""
        tabindex={-1}
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? [])
          // Choosing the same file again must fire a change.
          event.currentTarget.value = ''
          if (files.length > 0) void props.binding.pick(files)
        }}
      />
      <ActionButton
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label="Attach a file"
        aria-describedby={LIMITS_ID}
        tooltip={`Attach a file. ${ATTACHMENT_LIMIT_TEXT}`}
        disabled={props.disabled}
        data-chat-attach-button=""
        onClick={() => picker()?.click()}
      >
        <Paperclip aria-hidden="true" />
      </ActionButton>
      <span id={LIMITS_ID} class="sr-only">
        {ATTACHMENT_LIMIT_TEXT}
      </span>
    </>
  )
}

/**
 * The files staged for this conversation, with the host's own words for what is and is not
 * true of them. "Stored" never means "sent": the line under the files says so every time.
 */
export function ChatAttachments(props: { binding: AttachmentsBinding }): JSX.Element {
  const view = props.binding.view
  // Each file's own words are a toast, one per file, so the tray keeps its layout.
  const itemNotices = createMemo(() =>
    view()
      .items.filter(
        (item) => item.message && item.state !== 'uploading' && item.state !== 'removing'
      )
      .map((item) => ({
        key: `chat-attachment-${item.id}`,
        message: item.message!,
        tone: item.state === 'failed' ? ('error' as const) : ('warning' as const),
      }))
  )
  const shown = new Map<string, string>()
  createEffect(itemNotices, (notices) => {
    const current = new Set<string>()
    for (const notice of notices) {
      current.add(notice.key)
      if (shown.get(notice.key) === notice.message) continue
      shown.set(notice.key, notice.message)
      notify(notice.tone, notice.message, { key: notice.key })
    }
    for (const key of shown.keys())
      if (!current.has(key)) {
        shown.delete(key)
        dismissNotice(key)
      }
  })
  return (
    <div class="flex max-w-full min-w-0 flex-col gap-1" data-chat-attachments="">
      <Show when={view().items.length > 0}>
        <AttachmentList aria-label="Attached files">
          <For each={view().items}>
            {(item) => (
              <li class="min-w-0">
                <Attachment
                  name={item.name}
                  kind={item.previewSrc ? 'image' : 'text'}
                  variant={item.previewSrc ? 'card' : 'chip'}
                  {...(item.previewSrc ? { previewSrc: item.previewSrc } : {})}
                  size={item.byteLength}
                  status={
                    item.state === 'uploading' || item.state === 'removing'
                      ? 'uploading'
                      : item.state === 'stored'
                        ? 'ready'
                        : 'error'
                  }
                  statusLabel={
                    item.state === 'failed'
                      ? 'Not stored'
                      : item.state === 'unconfirmed' || item.state === 'unreconciled'
                        ? 'Not confirmed'
                        : item.state === 'removalUnconfirmed'
                          ? 'Removal not confirmed'
                          : undefined
                  }
                  removeLabel={
                    item.state === 'failed' || item.state === 'unreconciled'
                      ? `Dismiss ${item.name}`
                      : `Remove ${item.name}`
                  }
                  {...(item.state === 'stored' ||
                  item.state === 'removalUnconfirmed' ||
                  item.state === 'failed' ||
                  item.state === 'unreconciled'
                    ? { onRemove: () => void props.binding.remove(item.id) }
                    : {})}
                />
                <Show when={item.state === 'unconfirmed' && item.retryable}>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void props.binding.retry(item.id)}
                  >
                    Try again
                  </Button>
                </Show>
              </li>
            )}
          </For>
        </AttachmentList>
        <p
          role="status"
          class={
            view().items.some((item) => item.state === 'stored')
              ? 'm-0 px-1 text-xs text-muted-foreground'
              : 'sr-only'
          }
          data-chat-attachments-status={
            view().items.some((item) => item.state === 'stored') ? '' : undefined
          }
        >
          <Show when={view().items.some((item) => item.state === 'stored')}>
            {ATTACHMENT_STORED_TEXT}
          </Show>
        </p>
      </Show>
    </div>
  )
}
