import { dismissNotice, notify, notifyError } from '@adea-ai/app-ui/lib/notify'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { ApiClientError, type AgentHqApiClient } from '@adea-ai/api-client'
import { useArchivedProjectsQuery, useRestoreProjectMutation } from '@adea-ai/data'
import { SettingsRow } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { createSignal, For, Show } from 'solid-js'

import { focusAfterChange } from './settings-focus'
import { restoreConsequences, restoreFailureMessage } from './workspace-archived-projects-model'

type RestoreTarget = Readonly<{ id: string; name: string; version: number }>

/**
 * The workspace's archived projects, with an explicit Restore. A restore is the one way an archived
 * project becomes active again: it names what comes back, captures the project's ID and the revision
 * the owner saw when the row was listed, and sends the opt-in the server requires. A project that
 * changed since the listing is refused as a conflict and the list is read again; nothing is retried
 * on the owner's behalf. The list is a query, so it survives closing the panel and reflects archives
 * made from Chat or Dev.
 */
export function WorkspaceArchivedProjectsSettings(props: {
  client: AgentHqApiClient
  workspace: Readonly<{ id: string; name: string }>
}) {
  const archived = useArchivedProjectsQuery(props.client, () => props.workspace.id)
  const restore = useRestoreProjectMutation(props.client, () => props.workspace.id)
  const [target, setTarget] = createSignal<RestoreTarget | null>(null)
  const rows = () => archived.data ?? []

  let cancelButton: HTMLButtonElement | undefined
  function openConfirmation(project: RestoreTarget) {
    if (restore.isPending) return
    dismissNotice('archived-projects')
    setTarget({ id: project.id, name: project.name, version: project.version })
    focusAfterChange(() => cancelButton)
  }

  async function confirmRestore() {
    const captured = target()
    if (!captured || restore.isPending) return
    dismissNotice('archived-projects')
    try {
      await restore.mutateAsync({
        input: { confirmed: true, expectedVersion: captured.version },
        projectId: captured.id,
      })
      setTarget(null)
      notify('success', `${captured.name} is restored.`, { key: 'archived-projects' })
    } catch (failure) {
      notifyError(restoreFailureMessage(failure), { key: 'archived-projects' })
      if (failure instanceof ApiClientError && failure.status !== 401 && failure.status < 500) {
        setTarget(null)
        void archived.refetch()
      }
    }
  }

  return (
    <SettingsRow
      label="Archived projects"
      help={`Projects in ${props.workspace.name} that were archived. Restore one to bring it back.`}
      orientation="vertical"
    >
      <div class="flex flex-col gap-2">
        <Show
          when={!archived.isPending}
          fallback={<LoadingSkeleton label="Loading archived projects" shape="lines" count={2} />}
        >
          <Show
            when={!archived.isError}
            fallback={
              <div class="flex items-center gap-2">
                <p>Archived projects could not be loaded.</p>
                <Button variant="outline" size="sm" onClick={() => void archived.refetch()}>
                  Try again
                </Button>
              </div>
            }
          >
            <Show when={rows().length > 0} fallback={<p>No archived projects.</p>}>
              <ul class="flex flex-col gap-2">
                <For each={rows()}>
                  {(project) => (
                    <li class="flex flex-col gap-2">
                      <div class="flex items-center justify-between gap-2">
                        <span class="min-w-0 truncate" title={project.name}>
                          {project.name}
                        </span>
                        <Show when={target()?.id !== project.id}>
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={restore.isPending}
                            aria-label={`Restore ${project.name}`}
                            onClick={() =>
                              openConfirmation({
                                id: project.id,
                                name: project.name,
                                version: project.version,
                              })
                            }
                          >
                            Restore
                          </Button>
                        </Show>
                      </div>
                      <Show when={target()?.id === project.id ? target() : undefined}>
                        {(captured) => (
                          <div
                            class="flex flex-col gap-2"
                            role="group"
                            aria-label={`Restore ${captured().name}?`}
                          >
                            <p class="wrap-anywhere">Restore {captured().name}?</p>
                            <ul
                              class="flex list-disc flex-col gap-1 ps-5"
                              aria-label="Restore consequences"
                            >
                              <For each={restoreConsequences()}>
                                {(line) => (
                                  <li>
                                    <Text variant="label">{line}</Text>
                                  </li>
                                )}
                              </For>
                            </ul>
                            <div class="flex items-center gap-2">
                              <Button
                                disabled={restore.isPending}
                                aria-busy={restore.isPending ? 'true' : 'false'}
                                onClick={() => void confirmRestore()}
                              >
                                <Show when={restore.isPending}>
                                  <Spinner size="inline" label={false} />
                                </Show>
                                Restore project
                              </Button>
                              <Button
                                ref={(element: HTMLButtonElement) => (cancelButton = element)}
                                variant="outline"
                                disabled={restore.isPending}
                                onClick={() => setTarget(null)}
                              >
                                Cancel
                              </Button>
                            </div>
                          </div>
                        )}
                      </Show>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          </Show>
        </Show>
      </div>
    </SettingsRow>
  )
}
