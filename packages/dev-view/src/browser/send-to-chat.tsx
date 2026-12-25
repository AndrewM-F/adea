/*
 * Send to chat: the browser pane's screenshots, picked elements and annotations go to the chat in
 * front of the person as files its tray stages for the next message (see send-to-chat-model.ts
 * for what each one carries, and send-target-model.ts for where it goes). A terminal takes the
 * text; an image it cannot take is put on the clipboard instead, for a harness that pastes images.
 */
import type {
  BrowserAnnotation,
  BrowserCapture,
  BrowserInspection,
} from '@adea-ai/types/dev-runtime'
import { FOLLOW_UP_ATTACHMENT_BYTES_MAX } from '@adea-ai/types/dev-runtime-follow-ups'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { platformModifierKey } from '@adea-ai/ui/components/ui/kbd'
import { toast } from '@adea-ai/ui/components/ui/toast'
import { Camera, ClipboardCopy, GalleryVerticalEnd, MessageSquarePlus, X } from '@lucide/solid'
import { For, Show, createEffect, createSignal, onCleanup, type Accessor } from 'solid-js'

import { focusReturn } from '../focus-return'
import { isTerminalTarget } from '../keyboard'
import { followShortcuts } from '../shortcut-tooltip'
import { chordCaps, matchShortcut, shortcutTaken } from '../shortcuts'
import { commandError } from '../utility-command'
import { ToolbarActionButton } from '../toolbar-action-button'
import { burnMarks, captureBytes, capturePng, copyImageLater } from './capture-image'
import {
  ANNOTATION_IMAGES_MAX,
  CHAT_IMAGE_BYTES,
  annotationContextMarkdown,
  annotationMarks,
  captureExtension,
  capturedElementOf,
  chatFileName,
  elementContextMarkdown,
  elementTerminalText,
  groupAnnotationShots,
  type AnnotationGroup,
  type AnnotationShot,
} from './send-to-chat-model'
import { chooseSendTarget, sentToWords } from './send-target-model'
import {
  bytesFile,
  deliverToTarget,
  findSendTargets,
  textFile,
  trackSendTargets,
  type Delivery,
  type SendTarget,
} from './send-targets'

export type CaptureMode = BrowserCapture['mode']

export type SendToChatDeps = Readonly<{
  /** Runs `dev.browser.capture` for the active page; rejects with the host's answer. */
  capture(
    mode: CaptureMode,
    options?: Readonly<{
      selector?: string
      clip?: Readonly<{ x: number; y: number; width: number; height: number }>
    }>
  ): Promise<BrowserCapture>
  /** A page is open and can be captured. */
  canCapture(): boolean
  pageUrl(): string
  pageTitle(): string
  /** Turns the element picker on or off. */
  togglePicker(): void
  /** Turns annotate mode on or off. */
  toggleAnnotate(): void
}>

type PendingPick = Readonly<{
  what: string
  targets: readonly SendTarget[]
  send(target: SendTarget): void
}>

const CAPTURE_WORDS: Record<CaptureMode, string> = {
  viewport: 'screenshot',
  full_page: 'full page screenshot',
  element: 'element',
}

function failure(error: unknown): string {
  const shown = commandError(error)
  if (shown.code === 'capability_unavailable') return 'This browser lane cannot take captures.'
  if (shown.code === 'limit_exceeded') return 'The page is too large to fit one chat image.'
  if (shown.code === 'not_found') return 'The element is no longer on the page.'
  return shown.message || 'The capture failed.'
}

const annotationWords = (count: number) => (count === 1 ? 'annotation' : `${count} annotations`)

/** The chord a tooltip draws as keys. */
export function chordTooltip(id: string): string[] {
  followShortcuts()
  return chordCaps(id, platformModifierKey())
}

/** The chord a menu row shows, in the platform's own form. */
export function chordText(id: string): string {
  const mac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform)
  followShortcuts()
  const caps = chordCaps(id, platformModifierKey())
  return mac ? caps.map((key) => (key === 'Alt' ? '⌥' : key)).join('') : caps.join('+')
}

/** Hands the content over and says how it went; false when the target refused it. */
async function deliver(target: SendTarget, delivery: Delivery, what: string): Promise<boolean> {
  const refusal = await deliverToTarget(target, delivery)
  if (refusal) toast.error(refusal)
  // A chat stages the files for the person's next message; a terminal takes the text now.
  else
    toast.success(
      target.kind === 'chat'
        ? `Added the ${what} to ${sentToWords(target)}`
        : `Sent the ${what} to ${sentToWords(target)}`
    )
  return !refusal
}

/** Copies an image that is still being made; the call stays inside the click. */
function copyLater(png: Promise<Blob>, words: string): void {
  copyImageLater(png).then(
    () => toast.success(words),
    (error) => toast.error(error instanceof Error ? error.message : 'Could not copy the image')
  )
}

function imageFile(capture: BrowserCapture, label: string) {
  const name = chatFileName(
    capture.page.url,
    label,
    captureExtension(capture.screenshot.contentType)
  )
  return { name, file: bytesFile(name, captureBytes(capture)) }
}

export function createSendToChat(deps: SendToChatDeps) {
  const [busy, setBusy] = createSignal(false)
  const [pending, setPending] = createSignal<PendingPick>()
  const [shots, setShots] = createSignal<readonly AnnotationShot[]>([])
  const [batching, setBatching] = createSignal(0)
  const stopTracking = typeof document === 'undefined' ? () => {} : trackSendTargets()
  onCleanup(stopTracking)

  /** Runs a send once the target is known: at once, or after the person picks. */
  function route(
    what: string,
    needsFiles: boolean,
    send: (target: SendTarget) => void,
    otherwise: () => void
  ): void {
    setPending(undefined)
    const choice = chooseSendTarget(findSendTargets(), { needsFiles })
    if (choice.kind === 'target') send(choice.target)
    else if (choice.kind === 'pick') setPending({ what, targets: choice.targets, send })
    else otherwise()
  }

  function guarded(work: () => Promise<void>): void {
    if (busy()) return
    setBusy(true)
    work().finally(() => setBusy(false))
  }

  /** A screenshot of the visible area or the whole page, as an image in the chat. */
  function sendScreenshot(mode: 'viewport' | 'full_page'): void {
    if (!deps.canCapture()) {
      toast.error('Open a page to take a screenshot')
      return
    }
    const what = CAPTURE_WORDS[mode]
    route(
      what,
      true,
      (target) =>
        guarded(async () => {
          try {
            const capture = await deps.capture(mode)
            const image = imageFile(capture, mode === 'viewport' ? 'screenshot' : 'full page')
            await deliver(target, { files: [image.file], text: '' }, what)
          } catch (error) {
            toast.error(failure(error))
          }
        }),
      () => {
        // No chat can take an image: a terminal harness that pastes images gets it that way.
        if (findSendTargets().some((target) => target.kind === 'terminal'))
          copyLater(
            deps.capture(mode).then(capturePng),
            'Screenshot copied. Paste it into the terminal.'
          )
        else toast.error('Open a chat to send a screenshot')
      }
    )
  }

  function copyScreenshot(mode: 'viewport' | 'full_page'): void {
    if (!deps.canCapture()) {
      toast.error('Open a page to take a screenshot')
      return
    }
    copyLater(deps.capture(mode).then(capturePng), 'Copied the screenshot')
  }

  /** A picked element: its context file and its cropped image to a chat, its text to a terminal. */
  function sendElement(inspection: BrowserInspection): void {
    const element = inspection.element
    if (!element) return
    const url = deps.pageUrl()
    route(
      'element',
      false,
      (target) =>
        guarded(async () => {
          let capture: BrowserCapture | undefined
          if (target.kind === 'chat' && deps.canCapture()) {
            try {
              capture = await deps.capture('element', {
                selector: element.selector,
                ...(inspection.bounds ? { clip: inspection.bounds } : {}),
              })
            } catch (error) {
              toast.error(`${failure(error)} Sending the element without an image.`)
            }
          }
          const described = capturedElementOf(inspection, capture)
          if (!described) return
          const label = `element ${described.tag}`
          const image = capture ? imageFile(capture, label) : undefined
          const context = elementContextMarkdown({
            url: capture?.page.url ?? url,
            title: capture?.page.title ?? deps.pageTitle(),
            element: described,
            ...(image && capture
              ? {
                  image: {
                    name: image.name,
                    width: capture.screenshot.width,
                    height: capture.screenshot.height,
                  },
                }
              : {}),
          })
          await deliver(
            target,
            {
              files: [
                textFile(chatFileName(url, label, '.md'), context),
                ...(image ? [image.file] : []),
              ],
              text: elementTerminalText(url, described),
            },
            'element'
          )
        }),
      () => toast.error('Open a chat or a terminal to send the element to')
    )
  }

  /** A submitted annotation joins the batch with a capture of the view it was drawn on. */
  function annotationSubmitted(annotation: BrowserAnnotation): void {
    if (!deps.canCapture()) return
    setBatching((count) => count + 1)
    deps
      .capture('viewport')
      .then(
        (capture) => setShots((current) => [...current, { annotation, capture }]),
        (error) => toast.error(`${failure(error)} The annotation is not in the batch.`)
      )
      .finally(() => setBatching((count) => count - 1))
  }

  function clearAnnotations(): void {
    setShots([])
  }

  /** The notes and marked images of these views, together within what one message carries. */
  async function annotationFiles(groups: readonly AnnotationGroup[]) {
    const names = groups.map((group, index) =>
      chatFileName(
        group.capture.page.url,
        groups.length > 1 ? `annotations ${index + 1}` : 'annotations',
        '.jpg'
      )
    )
    const notes = textFile(
      chatFileName(deps.pageUrl(), 'annotations', '.md'),
      annotationContextMarkdown(groups, names)
    )
    const share = Math.floor((FOLLOW_UP_ATTACHMENT_BYTES_MAX - notes.size) / groups.length)
    const images = await Promise.all(
      groups.map(async (group, index) => {
        const burned = await burnMarks(
          group.capture,
          (width, height) => annotationMarks(group, width, height),
          Math.min(CHAT_IMAGE_BYTES, share)
        )
        return bytesFile(names[index]!, burned.bytes)
      })
    )
    return [...images, notes]
  }

  /**
   * The batched annotations as one message: the marked images and one notes file to a chat, the
   * notes alone to a terminal. Marks on more views than a message takes wait for the next one.
   */
  function sendAnnotations(): void {
    if (shots().length === 0) return
    route(
      annotationWords(shots().length),
      false,
      (target) =>
        guarded(async () => {
          try {
            const all = groupAnnotationShots(shots())
            const groups = target.kind === 'chat' ? all.slice(0, ANNOTATION_IMAGES_MAX) : all
            const sent = new Set(
              groups.flatMap((group) => group.marks.map((mark) => mark.annotation))
            )
            const left = shots().length - sent.size
            const taken = await deliver(
              target,
              target.kind === 'chat'
                ? { files: await annotationFiles(groups), text: '' }
                : { files: [], text: annotationContextMarkdown(groups, []) },
              annotationWords(sent.size)
            )
            // Annotations made while this one was on its way stay in the batch, and so does a
            // batch the chat refused.
            if (!taken) return
            setShots((current) => current.filter((shot) => !sent.has(shot.annotation)))
            if (left > 0)
              toast.info(`${left} more ${left === 1 ? 'is' : 'are'} ready for your next message.`)
          } catch (error) {
            toast.error(error instanceof Error ? error.message : 'Could not send the annotations')
          }
        }),
      () => toast.error('Open a chat or a terminal to send the annotations to')
    )
  }

  /** The browser chords, from anywhere in the view but a terminal; returns the stop. */
  const keyHandler = (event: KeyboardEvent) => {
    if (shortcutTaken(event) || event.repeat || isTerminalTarget(event.target)) return
    const run = matchShortcut(event, 'dev.browser-pick')
      ? deps.togglePicker
      : matchShortcut(event, 'dev.browser-screenshot')
        ? () => sendScreenshot('viewport')
        : matchShortcut(event, 'dev.browser-full-page')
          ? () => sendScreenshot('full_page')
          : matchShortcut(event, 'dev.browser-annotate')
            ? deps.toggleAnnotate
            : undefined
    if (!run) return
    event.preventDefault()
    event.stopPropagation()
    run()
  }

  function bindKeys(): () => void {
    if (typeof document === 'undefined') return () => {}
    // Capture: the page view forwards keys to the page, and these are not the page's.
    document.addEventListener('keydown', keyHandler, true)
    return () => document.removeEventListener('keydown', keyHandler, true)
  }

  return {
    busy,
    pending,
    shots,
    batching,
    cancelPick: () => setPending(undefined),
    sendScreenshot,
    copyScreenshot,
    sendElement,
    annotationSubmitted,
    clearAnnotations,
    sendAnnotations,
    bindKeys,
  }
}

export type SendToChat = ReturnType<typeof createSendToChat>

/** The toolbar's capture menu: a screenshot to chat, or to the clipboard. Render it inside a Toolbar. */
export function BrowserCaptureMenu(props: { controller: SendToChat; disabled?: boolean }) {
  return (
    <DropdownMenu placement="bottom-end">
      <DropdownMenuTrigger
        as={ToolbarActionButton}
        type="button"
        variant="outline"
        size="icon-sm"
        tooltip="Screenshot to chat"
        tooltipShortcut={chordTooltip('dev.browser-screenshot')}
        aria-label="Screenshot"
        disabled={props.disabled || props.controller.busy()}
        aria-busy={props.controller.busy() ? 'true' : 'false'}
      >
        <Camera aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent hideArrow>
        <DropdownMenuItem
          shortcut={chordText('dev.browser-screenshot')}
          onSelect={() => props.controller.sendScreenshot('viewport')}
        >
          <MessageSquarePlus aria-hidden="true" />
          Visible area to chat
        </DropdownMenuItem>
        <DropdownMenuItem
          shortcut={chordText('dev.browser-full-page')}
          onSelect={() => props.controller.sendScreenshot('full_page')}
        >
          <GalleryVerticalEnd aria-hidden="true" />
          Full page to chat
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => props.controller.copyScreenshot('viewport')}>
          <ClipboardCopy aria-hidden="true" />
          Copy visible area
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => props.controller.copyScreenshot('full_page')}>
          <ClipboardCopy aria-hidden="true" />
          Copy full page
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** Shown when more than one place could take the send: the person picks one. */
export function SendTargetPicker(props: { controller: SendToChat }) {
  let group: HTMLElement | undefined
  let returnFocus: (() => void) | undefined
  // It asks a question somewhere else in the pane, so it takes the keys, and gives them back.
  createEffect(
    () => props.controller.pending() !== undefined,
    (asking) => {
      if (!asking) return returnFocus?.()
      // After the menu that asked has closed and put focus back on its button.
      setTimeout(() => {
        returnFocus = focusReturn(() => undefined)
        group?.querySelector('button')?.focus()
      }, 0)
    },
    { defer: true }
  )
  return (
    <Show when={props.controller.pending()}>
      {(pending) => (
        <div
          class="dev-browser__send-pick"
          role="group"
          aria-label={`Send the ${pending().what} to`}
          data-send-target-picker=""
          ref={(element) => (group = element)}
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return
            event.stopPropagation()
            props.controller.cancelPick()
          }}
        >
          <span class="dev-browser__row-meta">Send to</span>
          <For each={pending().targets}>
            {(target) => (
              <Button
                type="button"
                variant="outline"
                size="sm"
                class="max-w-full"
                title={target.label}
                onClick={() => {
                  props.controller.cancelPick()
                  pending().send(target)
                }}
              >
                <span class="min-w-0 truncate">{target.label}</span>
              </Button>
            )}
          </For>
          <ActionButton
            type="button"
            variant="ghost"
            size="icon-sm"
            tooltip="Cancel"
            aria-label="Cancel sending"
            onClick={() => props.controller.cancelPick()}
          >
            <X aria-hidden="true" />
          </ActionButton>
        </div>
      )}
    </Show>
  )
}

/** The annotations waiting to go to chat together, under the annotate frame. */
export function AnnotationBatchBar(props: { controller: SendToChat }) {
  const count: Accessor<number> = () => props.controller.shots().length
  return (
    <Show when={count() > 0 || props.controller.batching() > 0}>
      <div class="dev-browser__actions" role="group" aria-label="Annotations to send">
        <span class="dev-browser__row-meta" role="status" aria-live="polite">
          <Show
            when={props.controller.batching() > 0}
            fallback={`${count()} ${count() === 1 ? 'annotation' : 'annotations'} ready`}
          >
            <Spinner size="inline" label="Capturing" />
          </Show>
        </span>
        <Button
          type="button"
          size="sm"
          variant="default"
          disabled={count() === 0 || props.controller.busy() || props.controller.batching() > 0}
          onClick={() => props.controller.sendAnnotations()}
        >
          <MessageSquarePlus aria-hidden="true" />
          Send to chat
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={count() === 0 || props.controller.busy()}
          onClick={() => props.controller.clearAnnotations()}
        >
          Clear
        </Button>
      </div>
    </Show>
  )
}
