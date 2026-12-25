// Window capture review on the desktop (adea#406). The shell announces a capture to every window
// with the id of the ADEA window used last; only that window loads the review (lazily, on the
// first capture) and takes the image. Mounted with the workspace, so a capture is never reviewed
// without one. While a window is being picked, Escape in any ADEA window cancels the pick, and a
// pick the shortcut started that ends without an image is reported here as a toast.
import { notify } from '@adea-ai/app-ui/lib/notify'
import { windowCaptureOutcomeText } from '@adea-ai/workspace-ui/platform'
import { createSignal, onCleanup, onSettled, Show } from 'solid-js'

import { currentDesktopWindow, listen } from '../lib/desktop-bridge'
import {
  desktopWindowCaptureReviewService,
  desktopWindowCaptureService,
  watchWindowCapture,
} from '../lib/desktop-platform-services'
import lazyComponent from './lazy-component'

const WindowCaptureReview = lazyComponent(
  () => import('@adea-ai/dev-view/window-capture').then((module) => module.WindowCaptureReview),
  { dismiss: (props) => props.onClose() }
)

export function DesktopWindowCapture() {
  const [captureId, setCaptureId] = createSignal<string>()
  let picking = false
  let disposed = false
  let unlisten: (() => void) | undefined
  let unwatch: (() => void) | undefined
  // Capture phase, ahead of the dialog or pane that would otherwise take Escape to close.
  const cancelOnEscape = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || !picking) return
    event.preventDefault()
    event.stopImmediatePropagation()
    void desktopWindowCaptureService.cancel().catch(() => undefined)
  }
  onCleanup(() => {
    disposed = true
    unlisten?.()
    unwatch?.()
    window.removeEventListener('keydown', cancelOnEscape, true)
  })

  onSettled(() => {
    if (disposed) return
    window.addEventListener('keydown', cancelOnEscape, true)
    unwatch = watchWindowCapture((state) => {
      if (disposed) return
      picking = state.capturing
      if (state.capturing || state.origin !== 'shortcut' || !state.status) return
      if (state.windowId !== currentDesktopWindow()) return
      const text = windowCaptureOutcomeText({ status: state.status })
      if (text) notify('error', text, { key: 'window-capture' })
    })
    void listen<{ captureId?: unknown; windowId?: unknown } | null>(
      'desktop-window-capture-ready',
      (event) => {
        if (disposed) return
        const payload = event?.payload
        if (typeof payload?.captureId !== 'string') return
        if (payload.windowId !== currentDesktopWindow()) return
        // A newer capture replaces one still under review; the older one is discarded on close.
        setCaptureId(payload.captureId)
      }
    ).then((dispose) => {
      if (disposed) dispose()
      else unlisten = dispose
    })
  })
  return (
    <Show when={captureId()} keyed>
      {(id) => (
        <WindowCaptureReview
          captureId={id}
          service={desktopWindowCaptureReviewService}
          onClose={() => setCaptureId(undefined)}
          announce={(text) => void notify('success', text)}
        />
      )}
    </Show>
  )
}
