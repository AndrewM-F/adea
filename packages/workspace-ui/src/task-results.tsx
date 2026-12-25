import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { ArtifactSummary, TaskSummary } from '@adea-ai/types'
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'

import { ResultRow } from './agent-result-row'
import { buildTaskResults, unlistedTaskArtifacts } from './agent-results-model'

export type TaskResultsPort = Pick<AgentHqApiClient, 'listArtifactsPage' | 'listArtifactsByIds'>

/** The newest artifacts one read asks for: the server's own page bound. */
const PAGE = 200

/**
 * What one Task produced: the files and links it lists and the artifacts made for it, read again
 * whenever the Task changes. It takes no room until there is something to show.
 */
export function TaskResults(props: { client: TaskResultsPort; task: TaskSummary }) {
  const [artifacts, setArtifacts] = createSignal<readonly ArtifactSummary[]>([])
  const key = createMemo(
    () => `${props.task.workspaceId}\u0000${props.task.id}\u0000${props.task.version}`
  )
  const source = () => ({ key: key(), client: props.client })
  let shownTask: string | undefined
  createEffect(source, ({ client }) => {
    const task = props.task
    if (shownTask !== task.id) setArtifacts([])
    shownTask = task.id
    let live = true
    void (async () => {
      const page = await client.listArtifactsPage(task.workspaceId, { limit: PAGE })
      const unlisted = unlistedTaskArtifacts(task, page.artifacts)
      const named = unlisted.length
        ? await client.listArtifactsByIds(task.workspaceId, unlisted).catch(() => [])
        : []
      if (live) setArtifacts([...page.artifacts, ...named])
    })().catch(() => {
      // The links a Task lists still show; its files show once a read answers.
    })
    return () => {
      live = false
    }
  })
  const results = createMemo(() => buildTaskResults(props.task, artifacts()))
  return (
    <Show when={results().length > 0}>
      <section aria-label="Results" class="flex flex-col gap-1" data-task-results="">
        <h4 class="m-0 px-1 text-sm text-muted-foreground">Results · {results().length}</h4>
        <ul class="m-0 flex list-none flex-col p-0">
          <For each={results()} keyed={(result) => result.key}>
            {(result) => <ResultRow result={result()} hideSource />}
          </For>
        </ul>
      </section>
    </Show>
  )
}
