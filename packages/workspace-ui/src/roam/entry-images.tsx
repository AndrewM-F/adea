/* The pictures of one message. Each is read from Roam when it is drawn, and held only while shown. */
import type {
  RoamConversationOps,
  RoamConversationTarget,
  RoamImage,
} from '@adea-ai/types/roam/conversation'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import { createEffect, createSignal, For, Show } from 'solid-js'

/** Only kinds a browser draws as a picture. */
const DRAWN = /^image\/(png|jpeg|gif|webp|avif)$/

export function RoamImages(props: {
  roam: RoamConnection<RoamConversationOps>
  target: RoamConversationTarget
  images: readonly RoamImage[]
}) {
  return (
    <ul class="m-0 flex list-none flex-wrap justify-end gap-2 p-0" aria-label="Pictures">
      <For each={props.images}>
        {(image) => (
          <li class="min-w-0">
            <Picture roam={props.roam} target={props.target} image={image} />
          </li>
        )}
      </For>
    </ul>
  )
}

function Picture(props: {
  roam: RoamConnection<RoamConversationOps>
  target: RoamConversationTarget
  image: RoamImage
}) {
  const [source, setSource] = createSignal<string>()
  const [failed, setFailed] = createSignal(false)
  createEffect(
    () => ({ roam: props.roam, target: props.target, image: props.image }),
    ({ roam, target, image }) => {
      setSource(undefined)
      setFailed(!DRAWN.test(image.mimeType))
      if (!DRAWN.test(image.mimeType)) return
      const controller = new AbortController()
      roam
        .call('conversation.image', { ...target, ref: image.ref }, { signal: controller.signal })
        .then(
          ({ data }) => {
            if (!controller.signal.aborted) setSource(`data:${image.mimeType};base64,${data}`)
          },
          () => {
            if (!controller.signal.aborted) setFailed(true)
          }
        )
      return () => controller.abort()
    }
  )
  return (
    <Show
      when={source()}
      fallback={
        <span class="text-xs text-muted-foreground">
          {failed() ? 'This picture could not be shown' : 'Loading a picture'}
        </span>
      }
    >
      {(src) => (
        <img
          src={src()}
          alt="Attached picture"
          width={props.image.width ?? undefined}
          height={props.image.height ?? undefined}
          class="h-auto max-h-64 w-auto max-w-full rounded-lg border border-border object-contain"
        />
      )}
    </Show>
  )
}
