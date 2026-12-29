/*
 * Browser preview shell (#422). The shared FloatingPreview owns bounded drag,
 * resize, and keyboard movement; this pane supplies the lane's page, copied
 * from the canvas the pane already draws.
 */
import { createEffect, createSignal, onSettled, Show } from 'solid-js'

import type { BrowserLane } from '@adea-ai/types/dev-runtime'
import { FloatingPreview } from '@adea-ai/ui/components/layout/floating-preview'

import { createPageVisible } from '../polling'
import { LANE_KIND_LABEL } from './lane-kind-label'

/** The box floats at a desktop page's shape until the page's own is known. */
const DEFAULT_SOURCE = { width: 1280, height: 800 }
/** Often enough to follow a page, seldom enough to cost nothing beside it. */
const COPY_EVERY_MS = 200

export function MiniPreview(props: {
  lane?: BrowserLane
  /** The pane's page canvas; hidden while the lane has no page to show. */
  page?: () => HTMLCanvasElement | undefined
  onClose(): void
}) {
  const [source, setSource] = createSignal(DEFAULT_SOURCE)
  const [shown, setShown] = createSignal(false)
  let copy: HTMLCanvasElement | undefined

  const mirror = () => {
    const page = props.page?.()
    const live = Boolean(props.lane && page?.isConnected && !page.hidden)
    setShown(live)
    if (!live || !page || !copy || document.hidden) return
    const { width, height } = page
    if (copy.width !== width || copy.height !== height) {
      copy.width = width
      copy.height = height
      setSource({ width, height })
    }
    copy.getContext('2d')?.drawImage(page, 0, 0)
  }
  const pageVisible = createPageVisible()
  createEffect(pageVisible, (visible) => {
    if (!visible) return
    mirror()
    const timer = setInterval(mirror, COPY_EVERY_MS)
    return () => clearInterval(timer)
  })
  onSettled(() => mirror())

  return (
    // The host hook container (`.dev-browser-mini` in browser-pane.css) sizes
    // the published header band to its Move control; the preview itself
    // positions against the pane exactly as it would unwrapped.
    <div class="dev-browser-mini">
      <FloatingPreview label="Browser preview" source={source()} onClose={props.onClose}>
        <div
          class="dev-browser-mini__viewport"
          data-empty={props.lane && shown() ? 'false' : 'true'}
          role="status"
        >
          <canvas
            ref={(element) => (copy = element)}
            class="dev-browser-mini__page"
            role="img"
            aria-label="The page, live"
            hidden={!shown()}
          />
          <Show when={!shown()}>
            <Show when={props.lane} fallback={<span>No lane attached</span>}>
              {(lane) => (
                <span class="dev-terminal-muted">Mirroring {LANE_KIND_LABEL[lane().kind]}</span>
              )}
            </Show>
          </Show>
        </div>
      </FloatingPreview>
    </div>
  )
}
