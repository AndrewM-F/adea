/*
 * Window capture review (adea#406): the capture the shell just took, shown before anything is
 * done with it. Attach stages it in the chat in front of the person, where the tray shows it and
 * it can still be removed; nothing is sent and no agent runs. Discard forgets it. The image is
 * taken from the shell once and lives only in this page until then.
 */
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Button } from '@adea-ai/ui/components/ui/button'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { createSignal, For, onCleanup, onSettled, Show } from 'solid-js'

import { fitImageUnder } from '../browser/capture-image'
import { base64Bytes, CHAT_IMAGE_BYTES } from '../browser/send-to-chat-model'
import {
  bytesFile,
  deliverToTarget,
  findSendTargets,
  type SendTarget,
} from '../browser/send-targets'
import {
  captureContextNote,
  captureFileName,
  captureSummary,
  captureTarget,
  type WindowCaptureImage,
  type WindowCaptureReviewService,
} from './model'

export function WindowCaptureReview(props: {
  captureId: string
  service: WindowCaptureReviewService
  /** The review closed: attached, discarded or dismissed. */
  onClose: () => void
  /** Says where the capture went (the host's toast). */
  announce?: (text: string) => void
}) {
  const [image, setImage] = createSignal<WindowCaptureImage | undefined>()
  const [url, setUrl] = createSignal<string | undefined>()
  const [error, setError] = createSignal<string | undefined>()
  createNoticeToast(error, { key: 'window-capture-review' })
  const [choices, setChoices] = createSignal<readonly SendTarget[]>([])
  const [busy, setBusy] = createSignal(false)
  // The chats on screen, read before the dialog opens: it makes the page behind it inert, and an
  // inert composer is not a target.
  const onScreen = findSendTargets(document)
  let attached = false

  onSettled(() => {
    void props.service.take(props.captureId).then(
      (taken) => {
        setImage(taken)
        setUrl(
          URL.createObjectURL(
            new Blob([base64Bytes(taken.contentBase64) as BlobPart], { type: taken.contentType })
          )
        )
      },
      (caught: unknown) =>
        setError(
          caught instanceof Error && caught.message.includes('wrong_workspace')
            ? 'This capture belongs to another workspace and was discarded.'
            : 'This capture is no longer available.'
        )
    )
  })
  onCleanup(() => {
    const current = url()
    if (current) URL.revokeObjectURL(current)
    // Dismissed without attaching: the shell forgets it too (it was taken already, so this is
    // only a second guarantee).
    if (!attached) void props.service.discard(props.captureId).catch(() => undefined)
  })

  const attachTo = async (target: SendTarget) => {
    const taken = image()
    if (!taken) return
    setBusy(true)
    setError(undefined)
    try {
      const fitted = await fitImageUnder(
        base64Bytes(taken.contentBase64),
        taken.contentType,
        CHAT_IMAGE_BYTES
      )
      const refusal = await deliverToTarget(target, {
        files: [bytesFile(captureFileName(taken.metadata), fitted.bytes)],
        text: '',
      })
      if (refusal) {
        setError(refusal)
        return
      }
      attached = true
      props.announce?.('Window capture added to the chat draft.')
      props.onClose()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'The capture could not be attached.')
    } finally {
      setBusy(false)
    }
  }

  const attach = () => {
    const choice = captureTarget(onScreen.filter((target) => target.element.isConnected))
    if (choice.kind === 'target') void attachTo(choice.target)
    else if (choice.kind === 'pick') setChoices(choice.targets)
    else setError('Open a session’s chat to attach this capture.')
  }

  return (
    <ModalDialog
      open
      onClose={props.onClose}
      title="Window capture"
      description="Review the capture before it joins a chat draft. Nothing is sent on its own."
    >
      <div class="flex flex-col gap-4" data-window-capture-review>
        <Show when={url()}>
          {(src) => (
            <img
              class="max-h-96 w-full rounded-md border border-border object-contain"
              src={src()}
              alt="The captured window"
            />
          )}
        </Show>
        <Show when={image()}>
          {(taken) => (
            <div class="flex flex-col gap-1">
              <Text variant="caption">{captureSummary(taken().metadata)}</Text>
              <Show when={captureContextNote(taken().metadata)}>
                {(note) => (
                  <Text variant="caption" tone="muted">
                    {note()}
                  </Text>
                )}
              </Show>
            </div>
          )}
        </Show>
        <Show when={choices().length > 0}>
          <div
            class="flex flex-col gap-2"
            role="group"
            aria-label="Choose a chat"
            ref={(element) =>
              // It asks above the button that was pressed.
              queueMicrotask(() => element.querySelector('button')?.focus())
            }
          >
            <Text variant="caption" tone="muted">
              Several chats are open. Choose the draft to attach it to.
            </Text>
            <For each={choices()}>
              {(target, index) => (
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy()}
                  onClick={() => void attachTo(target)}
                >
                  <span
                    class="min-w-0 truncate"
                    title={`${target.label} ${index() + 1}`}
                  >{`${target.label} ${index() + 1}`}</span>
                </Button>
              )}
            </For>
          </div>
        </Show>
        <div class="flex justify-end gap-2">
          <Button type="button" variant="ghost" disabled={busy()} onClick={props.onClose}>
            Discard
          </Button>
          <Button type="button" disabled={busy() || !image()} onClick={attach}>
            Attach to draft
          </Button>
        </div>
      </div>
    </ModalDialog>
  )
}
