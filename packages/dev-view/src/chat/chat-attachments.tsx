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
  type TrayItem,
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
const ATTACHMENT_ACCEPT = [
  ...ATTACHMENT_EXTENSIONS,
  'text/plain',
  'image/png',
  'image/jpeg',
  'image/webp',
].join(',')
const ATTACH_TOOLTIP = `Attach a file. ${ATTACHMENT_LIMIT_TEXT}`

type AttachmentNotice = Readonly<{ key: string; message: string; tone: 'error' | 'warning' }>
type AttachmentProjection = Readonly<{
  hasStored: boolean
  notices: readonly AttachmentNotice[]
}>
const NO_NOTICE = Symbol('no-attachment-notice')
const noticeByItem = new WeakMap<TrayItem, AttachmentNotice | typeof NO_NOTICE>()
const projectionByItems = new WeakMap<readonly TrayItem[], AttachmentProjection>()

/** One pass over the tray's immutable items: whether a stored line is shown and the toasts. */
function attachmentProjection(items: readonly TrayItem[]): AttachmentProjection {
  const cached = projectionByItems.get(items)
  if (cached !== undefined) return cached
  let hasStored = false
  const notices: AttachmentNotice[] = []
  for (const item of items) {
    const state = item.state
    if (state === 'stored') hasStored = true
    const known = noticeByItem.get(item)
    if (known === NO_NOTICE) continue
    if (known !== undefined) {
      notices.push(known)
      continue
    }
    if (state !== 'uploading' && state !== 'removing') {
      const message = item.message
      if (message) {
        const notice: AttachmentNotice = {
          key: `chat-attachment-${item.id}`,
          message,
          tone: state === 'failed' ? 'error' : 'warning',
        }
        noticeByItem.set(item, notice)
        notices.push(notice)
        continue
      }
    }
    noticeByItem.set(item, NO_NOTICE)
  }
  const projection = { hasStored, notices }
  projectionByItems.set(items, projection)
  return projection
}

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
        accept={ATTACHMENT_ACCEPT}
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
        tooltip={ATTACH_TOOLTIP}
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
  const items = createMemo(() => view().items)
  const projection = createMemo(() => attachmentProjection(items()))
  // Each file's own words are a toast, one per file, so the tray keeps its layout.
  const itemNotices = createMemo<readonly AttachmentNotice[]>((previous) => {
    const next = projection().notices
    if (
      previous !== undefined &&
      previous.length === next.length &&
      previous.every((notice, index) => {
        const other = next[index]!
        return (
          notice.key === other.key && notice.message === other.message && notice.tone === other.tone
        )
      })
    )
      return previous
    return next
  })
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
  const hasStored = () => projection().hasStored
  return (
    <div class="flex max-w-full min-w-0 flex-col gap-1" data-chat-attachments="">
      <Show when={items().length > 0}>
        <AttachmentList aria-label="Attached files">
          <For each={items()}>
            {(item) => {
              const id = item.id
              const name = item.name
              const byteLength = item.byteLength
              const previewSrc = item.previewSrc
              const state = item.state
              const kind = previewSrc ? 'image' : 'text'
              const variant = previewSrc ? 'card' : 'chip'
              const status =
                state === 'uploading' || state === 'removing'
                  ? 'uploading'
                  : state === 'stored'
                    ? 'ready'
                    : 'error'
              const statusLabel =
                state === 'failed'
                  ? 'Not stored'
                  : state === 'unconfirmed' || state === 'unreconciled'
                    ? 'Not confirmed'
                    : state === 'removalUnconfirmed'
                      ? 'Removal not confirmed'
                      : undefined
              const removeLabel =
                state === 'failed' || state === 'unreconciled'
                  ? `Dismiss ${name}`
                  : `Remove ${name}`
              const removable =
                state === 'stored' ||
                state === 'removalUnconfirmed' ||
                state === 'failed' ||
                state === 'unreconciled'
              const onRemove = removable ? () => void props.binding.remove(id) : undefined
              const canRetry = state === 'unconfirmed' && item.retryable
              return (
                <li class="min-w-0">
                  <Attachment
                    name={name}
                    kind={kind}
                    variant={variant}
                    previewSrc={previewSrc}
                    size={byteLength}
                    status={status}
                    statusLabel={statusLabel}
                    removeLabel={removeLabel}
                    onRemove={onRemove}
                  />
                  <Show when={canRetry}>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => void props.binding.retry(id)}
                    >
                      Try again
                    </Button>
                  </Show>
                </li>
              )
            }}
          </For>
        </AttachmentList>
        <p
          role="status"
          class={hasStored() ? 'm-0 px-1 text-xs text-muted-foreground' : 'sr-only'}
          data-chat-attachments-status={hasStored() ? '' : undefined}
        >
          <Show when={hasStored()}>{ATTACHMENT_STORED_TEXT}</Show>
        </p>
      </Show>
    </div>
  )
}
