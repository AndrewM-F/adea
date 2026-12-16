import { AlertTriangle, Inbox, RefreshCw } from '@lucide/solid'
import { children as resolveChildren, createUniqueId, For, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'
import { ApiClientError } from '@adea-ai/api-client'
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@adea-ai/ui/components/ui/empty'
import { Skeleton } from '@adea-ai/ui/components/ui/skeleton'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Heading } from '@adea-ai/ui/components/ui/typography'

export function WorkspaceSkeleton(props: { label?: string }) {
  return (
    <div
      class="conventional-skeleton"
      aria-busy="true"
      aria-label={props.label ?? 'Loading workspace'}
    >
      <For each={Array.from({ length: 6 })}>
        {() => (
          <Skeleton class="h-3 w-104 max-w-3/4 nth-2:w-80 nth-2:max-w-3/5 nth-3:w-92 nth-3:max-w-2/3" />
        )}
      </For>
    </div>
  )
}

export function WorkspaceEmpty(props: { action?: JSX.Element; detail: string; title: string }) {
  // The action is built once, so deciding to draw it does not build a second copy.
  const action = resolveChildren(() => props.action)
  const titleId = createUniqueId()
  return (
    <Empty role="region" aria-labelledby={titleId}>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Inbox aria-hidden="true" />
        </EmptyMedia>
        <EmptyTitle id={titleId}>{props.title}</EmptyTitle>
        <EmptyDescription>{props.detail}</EmptyDescription>
      </EmptyHeader>
      <Show when={action()}>{action()}</Show>
    </Empty>
  )
}

function errorCopy(error: unknown) {
  if (error instanceof ApiClientError) {
    if (error.status === 401) return 'Your session expired. Sign in again to continue.'
    if (error.status === 403) return 'You do not have permission to use this workspace.'
    if (error.status === 404) return 'This workspace item is no longer available.'
    if (error.status === 409) return 'Changed elsewhere. Reload.'
    if (error.status === 400) return 'Check the fields and try again.'
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine) return 'Offline. Your draft is saved.'
  return 'Couldn’t load this. Nothing changed.'
}

export function WorkspaceError(props: { error: unknown; retry?: () => void }) {
  return (
    <section class="conventional-error" role="alert">
      <AlertTriangle aria-hidden="true" />
      <div>
        <Heading as="h2" size="card" tone="foreground">
          Something interrupted the workspace
        </Heading>
        <p>{errorCopy(props.error)}</p>
      </div>
      <Show when={props.retry}>
        {(retry) => (
          <Button type="button" variant="secondary" onClick={() => retry()()}>
            <RefreshCw aria-hidden="true" />
            Retry
          </Button>
        )}
      </Show>
    </section>
  )
}
