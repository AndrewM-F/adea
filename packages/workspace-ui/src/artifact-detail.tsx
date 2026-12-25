import type { AgentHqApiClient } from '@adea-ai/api-client'
import { artifactQueryKeys, settledData } from '@adea-ai/data'
import type { ArtifactSummary } from '@adea-ai/types'
import { notifyError } from '@adea-ai/app-ui/lib/notify'
import { FileText, X } from '@lucide/solid'
import { useQuery } from '@tanstack/solid-query'
import { createEffect, createMemo, Show } from 'solid-js'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Card, CardContent } from '@adea-ai/ui/components/ui/card'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { Heading } from '@adea-ai/ui/components/ui/typography'
import { artifactAttachment } from './artifact-attachment'

/**
 * An Artifact opened by id, such as from workspace search. It can be older than the newest page of
 * the Artifact list, so one the list does not hold is read on its own. One that cannot be opened,
 * or is deleted while it is open, says so and closes instead of waiting to appear later.
 */
export function OpenArtifact(props: {
  artifactId: string
  artifacts: readonly ArtifactSummary[]
  client: AgentHqApiClient
  dismiss: () => void
  openTask: (taskId: string) => void
  workspaceId: string
}) {
  const listed = createMemo(() => props.artifacts.find(({ id }) => id === props.artifactId))
  const named = useQuery(() => {
    const { artifactId, client, workspaceId } = props
    return {
      queryKey: [...artifactQueryKeys.all(workspaceId), 'open', artifactId],
      queryFn: async () => ({
        artifact: (await client.listArtifactsByIds(workspaceId, [artifactId])).find(
          ({ id }) => id === artifactId
        ),
      }),
      enabled: !listed(),
      retry: false,
      staleTime: 0,
    }
  })
  const artifact = createMemo(() => listed() ?? settledData(named)?.artifact)
  createEffect(
    () => {
      if (artifact() || named.isFetching) return undefined
      if (named.isError) return 'The Artifact could not be opened. Try again.'
      return named.isSuccess
        ? 'This Artifact was deleted, or you no longer have access.'
        : undefined
    },
    (problem) => {
      if (!problem) return
      notifyError(problem, { key: 'artifact-open-error' })
      props.dismiss()
    }
  )
  return (
    <Show when={artifact()} fallback={<LoadingBar label="Opening Artifact" />}>
      {(shown) => (
        <ArtifactDetail artifact={shown()} dismiss={props.dismiss} openTask={props.openTask} />
      )}
    </Show>
  )
}

export function ArtifactDetail(props: {
  artifact: ArtifactSummary
  dismiss: () => void
  openTask: (taskId: string) => void
}) {
  return (
    <section class="conventional-artifact-detail" aria-labelledby="artifact-title">
      <header class="conventional-surface-header">
        <div class="min-w-0 flex-1">
          <span>Artifact</span>
          <Heading as="h1" size="title" id="artifact-title">
            <span class="block truncate" title={props.artifact.filename}>
              {props.artifact.filename}
            </span>
          </Heading>
        </div>
        <ActionButton
          type="button"
          aria-label="Dismiss Artifact details"
          tooltip="Dismiss Artifact details"
          variant="ghost"
          size="icon-sm"
          onClick={() => props.dismiss()}
        >
          <X aria-hidden="true" />
        </ActionButton>
      </header>
      <Card class="mx-auto my-8 w-full max-w-2xl self-start">
        <CardContent>
          <div class="grid grid-cols-1 gap-3 wrap-anywhere">
            <FileText aria-hidden="true" class="size-8 text-primary" />
            <p>{props.artifact.mediaType}</p>
            <p>{artifactAttachment(props.artifact).statusLabel ?? 'Available'}</p>
            <p>
              {props.artifact.sizeBytes.toLocaleString()}{' '}
              {props.artifact.sizeBytes === 1 ? 'byte' : 'bytes'}
            </p>
            <Show when={props.artifact.taskId}>
              {(taskId) => (
                <Button type="button" onClick={() => props.openTask(taskId())}>
                  Open linked Task
                </Button>
              )}
            </Show>
          </div>
        </CardContent>
      </Card>
    </section>
  )
}
