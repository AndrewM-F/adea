// A region of a view that is on screen while its own data still loads, drawn as the shape it will
// take: grey rows, cards or lines in place of the list, grid or text that comes. The app's
// loading rule (the loading-indicators lint and AGENTS.md):
// - a whole view or page that is not ready yet shows the window's LoadingBar and nothing else;
// - a region of a view that is ready shows this skeleton when its shape is known;
// - the Spinner (LoadingIndicator) is for an action in flight (a button, a row's status) and for a
//   small surface whose shape is unknown, such as a popover's answer.
// Empty states show only once the read has settled, never while it runs.
import { For } from 'solid-js'

import { Skeleton } from '@adea-ai/ui/components/ui/skeleton'
import { cn } from '../lib/utils'

export type LoadingSkeletonShape = 'rows' | 'cards' | 'lines' | 'tiles' | 'chat'

/** Widths that make a column of lines read as text rather than as a block. */
const LINE_WIDTHS = ['w-full', 'w-5/6', 'w-2/3', 'w-3/4', 'w-1/2'] as const

export function LoadingSkeleton(props: {
  /** What is loading, read to screen readers ("Loading machines"). */
  label: string
  /** The shape of what comes: list rows (default), cards, lines of text, tiles, or centered chat turns. */
  shape?: LoadingSkeletonShape
  /** How many placeholders; 3 by default (6 for tiles, 2 for chat turns). */
  count?: number
  class?: string
}) {
  const shape = () => props.shape ?? 'rows'
  const items = () =>
    Array.from(
      { length: props.count ?? (shape() === 'tiles' ? 6 : shape() === 'chat' ? 2 : 3) },
      (_, index) => index
    )
  return (
    <div
      data-slot="loading-skeleton"
      data-shape={shape()}
      role="status"
      aria-busy="true"
      aria-label={props.label}
      class={cn(
        shape() === 'tiles'
          ? 'grid grid-cols-2 gap-3 sm:grid-cols-3'
          : shape() === 'chat'
            ? 'mx-auto flex w-full max-w-3xl flex-col gap-6'
            : 'flex flex-col gap-2',
        props.class
      )}
    >
      <For each={items()}>
        {(index) =>
          shape() === 'chat' ? (
            <div class="flex flex-col gap-4">
              <div class="flex justify-end">
                <div class={index % 2 === 0 ? 'w-2/5 max-w-80' : 'w-1/2 max-w-96'}>
                  <Skeleton class="h-10 w-full" />
                </div>
              </div>
              <div class="flex flex-col gap-2.5">
                <div class="flex items-center gap-2">
                  <Skeleton class="size-6 shrink-0" />
                  <Skeleton class="h-3.5 w-20" />
                </div>
                <div class="flex flex-col gap-2">
                  <div class="w-full">
                    <Skeleton class="h-3.5 w-full" />
                  </div>
                  <div class={index % 2 === 0 ? 'w-5/6' : 'w-3/4'}>
                    <Skeleton class="h-3.5 w-full" />
                  </div>
                  <div class={index % 2 === 0 ? 'w-2/3' : 'w-1/2'}>
                    <Skeleton class="h-3.5 w-full" />
                  </div>
                </div>
              </div>
            </div>
          ) : shape() === 'lines' ? (
            // The width sits on a wrapper: a skeleton's own class stays static for the lint.
            <div class={LINE_WIDTHS[index % LINE_WIDTHS.length]}>
              <Skeleton class="h-4 w-full" />
            </div>
          ) : shape() === 'cards' ? (
            <Skeleton class="h-24 w-full" />
          ) : shape() === 'tiles' ? (
            <Skeleton class="aspect-square w-full" />
          ) : (
            <div class="flex items-center gap-3">
              <Skeleton class="size-8 shrink-0" />
              <div class="flex min-w-0 flex-1 flex-col gap-1.5">
                <div class={index % 2 === 0 ? 'w-1/2' : 'w-2/3'}>
                  <Skeleton class="h-3.5 w-full" />
                </div>
                <Skeleton class="h-3 w-1/3" />
              </div>
            </div>
          )
        }
      </For>
    </div>
  )
}
