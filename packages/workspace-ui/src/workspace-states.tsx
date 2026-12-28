import { AlertTriangle, Inbox } from '@lucide/solid'
import { children as resolveChildren, createUniqueId, For, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'
import { ApiClientError } from '@adea-ai/api-client'
import { keyringProblemText } from '@adea-ai/dev-view/keyring-copy'
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyState,
  EmptyTitle,
} from '@adea-ai/ui/components/ui/empty'
import { Skeleton } from '@adea-ai/ui/components/ui/skeleton'

/** A text region still loading (messages, replies, a turn's progress): six lines of skeleton. */
export function WorkspaceSkeleton(props: { label?: string }) {
  return (
    <div
      class="conventional-skeleton"
      role="status"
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
        <EmptyTitle role="heading" aria-level={2} id={titleId}>
          {props.title}
        </EmptyTitle>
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

/**
 * What to say when this computer's keyring cannot be opened: the shell keeps the workspace sealed
 * and names the missing piece where it knows it (Linux). It reads the keyring as it starts, so a
 * named problem is fixed by a restart and Retry could not help.
 */
function keyringError(error: unknown) {
  if (!(error instanceof ApiClientError) || error.code !== 'credential_store_unavailable')
    return undefined
  const problem = keyringProblemText(error.reason)
  return {
    detail: problem ?? 'It can’t be opened. Unlock it, then restart ADEA.',
    retry: problem === undefined,
  }
}

/** A view whose data could not load: it takes the view's room and offers Retry. */
export function WorkspaceError(props: { error: unknown; retry?: () => void }) {
  const keyring = () => keyringError(props.error)
  return (
    <EmptyState
      title={keyring() ? 'ADEA needs your system keyring' : 'Something interrupted the workspace'}
      detail={keyring()?.detail ?? errorCopy(props.error)}
      headingLevel={2}
      announceAs="alert"
      icon={<AlertTriangle aria-hidden="true" />}
      {...(props.retry && keyring()?.retry !== false
        ? { action: props.retry, actionLabel: 'Retry' }
        : {})}
    />
  )
}
