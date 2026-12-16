import { cn } from '@adea-ai/app-ui/lib/utils'
import { workspaceAccentRoles } from '@adea-ai/app-ui/components/workspace-accent'
import { paintAccentRoles } from '@adea-ai/ui/lib/accent-roles'
import { useOptionalTheme } from '@adea-ai/ui/components/theme/lazy'
import { Circle, GitPullRequest, Moon } from '@lucide/solid'
import { DotBadge } from '@adea-ai/ui/components/ui/badge'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@adea-ai/ui/components/ui/tooltip'
import { createEffect, createSignal, Match, Show, Switch } from 'solid-js'

import { leafStatusLabel, type LeafStatus } from './model'
import { ProjectIcon } from './project-icon'

/**
 * A leaf's status as a glyph plus its words. The glyph is decorative; the
 * visually hidden label carries the meaning, so colour is never the only
 * signal. With `detail` (what a leaf that needs the person waits for), the words
 * say it too, and with `tooltip` the glyph shows it on hover.
 */
export function LeafStatusIcon(props: {
  status: LeafStatus
  class?: string
  detail?: string
  tooltip?: boolean
}) {
  const glyph = () => (
    <Switch>
      <Match when={props.status === 'running'}>
        {/* The standard inline spinner, at its own 16px: the row's other glyphs are sized by
            the caller, the spinner never is. */}
        <Spinner size="inline" label={false} />
      </Match>
      <Match when={props.status === 'needs_you'}>
        {/* The app's accent dot, as on session tabs and pane headers: a wait, not a fault. */}
        <span
          aria-hidden="true"
          class={cn('inline-flex shrink-0 items-center justify-center', props.class)}
        >
          <DotBadge />
        </span>
      </Match>
      <Match when={props.status === 'in_review'}>
        <GitPullRequest aria-hidden="true" class={cn('text-info', props.class)} />
      </Match>
      <Match when={props.status === 'idle'}>
        <Circle aria-hidden="true" class={cn('scale-50 text-muted-foreground', props.class)} />
      </Match>
      <Match when={props.status === 'sleeping'}>
        <Moon aria-hidden="true" class={cn('text-muted-foreground', props.class)} />
      </Match>
    </Switch>
  )
  const words = () =>
    props.detail
      ? `${leafStatusLabel[props.status]}: ${props.detail}`
      : leafStatusLabel[props.status]
  return (
    <>
      <Show when={props.tooltip && props.detail} fallback={glyph()}>
        <Tooltip>
          <TooltipTrigger
            as="span"
            tabindex={-1}
            class="inline-flex"
            data-slot="leaf-status-detail"
          >
            {glyph()}
          </TooltipTrigger>
          <TooltipContent>{props.detail}</TooltipContent>
        </Tooltip>
      </Show>
      <span class="visually-hidden">{words()}</span>
    </>
  )
}

/**
 * A project row's icon, always in the accent: the project's own when it has
 * one, otherwise the workspace accent the tree is painted with, which itself
 * falls back to the app accent. Each level can override the one above it.
 */
export function ProjectGlyph(props: { iconKey?: string; accent?: string | null; class?: string }) {
  const theme = useOptionalTheme()
  const [host, setHost] = createSignal<HTMLSpanElement>()
  // The roles are read in the compute: they follow the accent and the theme's variant.
  createEffect(
    () => ({ element: host(), roles: workspaceAccentRoles(props.accent ?? null, theme) }),
    ({ element, roles }) => {
      if (element) paintAccentRoles(element, roles)
    }
  )
  return (
    <span ref={setHost} class={cn('flex text-primary', props.class)} data-slot="project-glyph">
      <ProjectIcon iconKey={props.iconKey} />
    </span>
  )
}
