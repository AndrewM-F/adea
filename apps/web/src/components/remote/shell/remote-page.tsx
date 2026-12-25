import { onCleanup, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { keepFocus } from '@adea-ai/workspace-ui/roam/keep-place'

import { useRemoteShell, type RemotePageChrome } from './remote-shell-context'

/**
 * One Octy page: its title and way back in the frame's top bar, its body, and an optional panel
 * beside it in a wide window. The body keeps a readable column unless the page fills the window.
 */
export function RemotePage(
  props: RemotePageChrome & {
    /** Controls in the page's own row above its body. */
    actions?: JSX.Element
    /** A panel at the end edge from 1024px, such as a conversation's Tasks. */
    aside?: JSX.Element
    /** A wider column, for a grid or a list beside its detail. */
    wide?: boolean
    children: JSX.Element
  }
) {
  const { showPage } = useRemoteShell()
  // The props object itself, so the bar follows a title that changes while the page is open.
  onCleanup(showPage(props))
  const fill = () => props.layout === 'fill'
  return (
    <div ref={keepFocus} class={cn('flex min-w-0 flex-1', { 'min-h-0': fill() })}>
      <main
        class={cn('@container mx-auto flex w-full min-w-0 flex-1 flex-col', {
          'min-h-0': fill(),
          'px-4 pt-2 pb-6 md:px-8 md:pt-8': !fill(),
          'max-w-3xl': !fill() && !props.wide,
          'max-w-6xl': !fill() && props.wide,
        })}
      >
        <Show when={props.actions}>
          {(actions) => (
            <div class="mb-4 flex flex-wrap items-center justify-end gap-2">{actions()}</div>
          )}
        </Show>
        {props.children}
      </main>
      <Show when={props.aside}>
        {(aside) => (
          <aside class="border-border hidden w-80 shrink-0 overflow-y-auto border-s p-4 lg:block">
            {aside()}
          </aside>
        )}
      </Show>
    </div>
  )
}

/** A section label above a list, with the list's size beside it. */
export function RemoteSection(props: { title: string; count?: number; children: JSX.Element }) {
  return (
    <section class="mb-6 flex min-w-0 flex-col gap-2">
      <h2 class="text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs font-semibold">
        <span class="truncate" title={props.title}>
          {props.title}
        </span>
        {props.count !== undefined ? <span class="shrink-0 font-medium">{props.count}</span> : null}
      </h2>
      {props.children}
    </section>
  )
}
