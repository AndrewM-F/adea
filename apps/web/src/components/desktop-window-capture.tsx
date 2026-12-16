// Window capture review on the desktop (adea#406). The shell announces a capture to every window
// with the id of the ADEA window used last; only that window loads the review (lazily, on the
// first capture) and takes the image. Mounted with the workspace, so a capture is never reviewed
// without one.
import { notify } from '@adea-ai/app-ui/lib/notify'
import { createSignal, onCleanup, onSettled, Show } from 'solid-js'

import { currentDesktopWindow, listen } from '../lib/desktop-bridge'
import { desktopWindowCaptureReviewService } from '../lib/desktop-platform-services'
import lazyComponent from './lazy-component'

const WindowCaptureReview = lazyComponent(() =>
  import('@adea-ai/dev-view/window-capture').then((module) => module.WindowCaptureReview)
)

export function DesktopWindowCapture() {
  const [captureId, setCaptureId] = createSignal<string>()
  let disposed = false
  let unlisten: (() => void) | undefined
  onCleanup(() => {
    disposed = true
    unlisten?.()
  })

  onSettled(() => {
    if (disposed) return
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
