// App-wide feedback for something that happened: a toast, never a bar inside a pane. A pane,
// a sidebar or a settings row keeps its layout, and the whole message is read at the toast's
// own width instead of wrapping inside a narrow column.
//
// Inline text stays for what a toast cannot carry: a field's validation beside its field, a
// pane that has nothing else to show, and a notice whose buttons are the way forward.
import { toast } from '@adea-ai/ui/components/ui/toast'
import type { JSX } from '@solidjs/web'
import { createEffect, createMemo, onCleanup } from 'solid-js'

export type NotifyTone = 'info' | 'success' | 'warning' | 'error'

export type NotifyOptions = Readonly<{
  description?: string
  /**
   * Names the subject. A toast for a key replaces the one shown for it before, so a retry
   * loop or a repeated failure never stacks copies.
   */
  key?: string
  /** Keep the toast until it is dismissed. Errors leave on a timer unless this is set. */
  persistent?: boolean
  /** A control inside the toast (Undo, Show). Never the only way to reach what it opens. */
  action?: () => JSX.Element
}>

/** An error that leaves on its own: long enough to read a sentence, short of a chore to close. */
export const NOTIFY_ERROR_DURATION_MS = 7000

const shownByKey = new Map<string, number>()

/** Shows `title` as a toast and returns its id. */
export function notify(tone: NotifyTone, title: string, options: NotifyOptions = {}): number {
  const text = title.trim()
  if (options.key) {
    const previous = shownByKey.get(options.key)
    if (previous !== undefined) toast.dismiss(previous)
  }
  const common = {
    ...(options.description ? { description: options.description } : {}),
    ...(options.persistent ? { persistent: true } : {}),
    ...(options.action ? { action: options.action } : {}),
  }
  const id =
    tone === 'error'
      ? toast.error(text, {
          ...common,
          persistent: options.persistent ?? false,
          ...(options.persistent ? {} : { duration: NOTIFY_ERROR_DURATION_MS }),
        })
      : tone === 'warning'
        ? toast.warning(text, common)
        : tone === 'success'
          ? toast.success(text, common)
          : toast.info(text, common)
  if (options.key) shownByKey.set(options.key, id)
  return id
}

export const notifyError = (title: string, options?: NotifyOptions) =>
  notify('error', title, options)
export const notifyWarning = (title: string, options?: NotifyOptions) =>
  notify('warning', title, options)
export const notifyInfo = (title: string, options?: NotifyOptions) => notify('info', title, options)
export const notifySuccess = (title: string, options?: NotifyOptions) =>
  notify('success', title, options)

/** Dismisses the toast shown for `key`, when one is. */
export function dismissNotice(key: string): void {
  const id = shownByKey.get(key)
  if (id === undefined) return
  shownByKey.delete(key)
  toast.dismiss(id)
}

/**
 * Toasts `message` each time it changes to a new text, and takes the toast down when it
 * clears. For a component that keeps its outcome in a signal: the signal stays the source of
 * truth and the toast replaces the bar that used to render it.
 */
export function createNoticeToast(
  message: () => string | null | undefined | false,
  options: NotifyOptions & {
    key: string
    /** Read as each text is shown, for a signal that holds both questions and failures. */
    tone?: NotifyTone | (() => NotifyTone)
  }
): void {
  // The memo's equality keeps a recomputed but unchanged text from toasting again.
  const text = createMemo(() => message() || null)
  // Several components can share a key: each takes down only the toast it put up itself.
  let shown: number | undefined
  const takeDown = () => {
    if (shown !== undefined && shownByKey.get(options.key) === shown) dismissNotice(options.key)
    shown = undefined
  }
  createEffect(text, (current) => {
    const { tone } = options
    if (current)
      shown = notify((typeof tone === 'function' ? tone() : tone) ?? 'error', current, options)
    else takeDown()
  })
  // A persistent toast stands for a condition of its component, and nothing takes it down once
  // that component is gone: a chat's stale-transcript toast stayed over the next session's chat.
  if (options.persistent) onCleanup(takeDown)
}
