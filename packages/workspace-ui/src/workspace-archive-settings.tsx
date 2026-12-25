import { dismissNotice, notifyError } from '@adea-ai/app-ui/lib/notify'
import { ApiClientError, type AgentHqApiClient } from '@adea-ai/api-client'
import { useArchiveWorkspaceMutation, useWorkspaceMembersQuery } from '@adea-ai/data'
import { SettingsRow } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { toast } from '@adea-ai/ui/components/ui/toast'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { createSignal, For, Show } from 'solid-js'

import { focusAfterChange } from './settings-focus'
import { archiveConsequences, type ArchiveMemberCount } from './workspace-archive-consequences'

type ArchiveTarget = Readonly<{ id: string; name: string }>

/** Maps the archive refusals the server names; anything else is a plain retry. */
function archiveFailureMessage(failure: unknown): string {
  if (failure instanceof ApiClientError) {
    if (failure.code === 'workspace_personal_protected')
      return 'Your personal workspace cannot be archived.'
    if (failure.code === 'workspace_unavailable') return 'Can’t archive this workspace.'
  }
  return 'Workspace could not be archived. Try again.'
}

/**
 * Archives an optional workspace for its owner. The confirmation captures the target by ID and name
 * when it opens, so a change to the active workspace while it is open cannot retarget the archive.
 * Archive hides the workspace for all of its members and keeps its history and links; the
 * confirmation lists those consequences, with the live member count, before the owner commits. The
 * server repeats the owner check and refuses Home. Reopen lives in the durable archived-workspaces list, not in this row. Success is a
 * shared toast rather than a line in this panel: archive moves the shell off the workspace, which
 * unmounts this panel, and the toast outlives it.
 */
export function WorkspaceArchiveSettings(props: {
  client: AgentHqApiClient
  workspace: Readonly<{ id: string; name: string }>
}) {
  const archive = useArchiveWorkspaceMutation(props.client)
  const [target, setTarget] = createSignal<ArchiveTarget | null>(null)
  // Read only while the confirmation is open, for the captured target, and read again each time it
  // opens: a cached list is not evidence of who is in the workspace now.
  const members = useWorkspaceMembersQuery(props.client, () => target()?.id, 0)
  // The count is stated only from a list that was just read successfully. Cached data behind a
  // refresh that is running, paused offline or failed is unverified, so it falls back to naming
  // every member. A paused query is not fetching, so only an idle fetch status proves the read ended.
  const memberCount = (): ArchiveMemberCount =>
    members.isSuccess && members.fetchStatus === 'idle' && members.data
      ? { state: 'known', total: members.data.members.length }
      : members.isError
        ? { state: 'unavailable' }
        : { state: 'loading' }

  let cancelButton: HTMLButtonElement | undefined
  function openConfirmation() {
    dismissNotice('workspace-archive')
    setTarget({ id: props.workspace.id, name: props.workspace.name })
    // The question replaces the pressed button; Cancel is the answer a repeated Enter may give.
    focusAfterChange(() => cancelButton)
  }

  async function confirmArchive() {
    const captured = target()
    if (!captured || archive.isPending) return
    dismissNotice('workspace-archive')
    try {
      await archive.mutateAsync({ confirmed: true, workspaceId: captured.id })
      setTarget(null)
      toast.success(`${captured.name} is archived`, {
        description: 'Its history and links are kept.',
      })
    } catch (failure) {
      // Said here, not from a signal: the page may be gone when the answer comes.
      notifyError(archiveFailureMessage(failure), { key: 'workspace-archive' })
    }
  }

  return (
    <SettingsRow
      label="Archive workspace"
      help="Hides it for all members. History is kept."
      orientation="vertical"
    >
      <div class="flex flex-col items-start gap-2">
        <Show
          when={target()}
          fallback={
            <Button variant="outline" disabled={archive.isPending} onClick={openConfirmation}>
              Archive workspace
            </Button>
          }
        >
          {(captured) => (
            <div
              class="flex flex-col items-start gap-2"
              role="group"
              aria-label={`Archive ${captured().name}?`}
            >
              <p class="wrap-anywhere">Archive {captured().name}?</p>
              <ul class="flex list-disc flex-col gap-1 ps-5" aria-label="Archive consequences">
                <For each={archiveConsequences(memberCount())}>
                  {(line) => (
                    <li>
                      <Text variant="label">{line}</Text>
                    </li>
                  )}
                </For>
              </ul>
              <div class="flex items-center gap-2">
                <Button
                  disabled={archive.isPending}
                  aria-busy={archive.isPending ? 'true' : 'false'}
                  onClick={() => void confirmArchive()}
                >
                  <Show when={archive.isPending}>
                    <Spinner size="inline" label={false} />
                  </Show>
                  Archive workspace
                </Button>
                <Button
                  ref={(element: HTMLButtonElement) => (cancelButton = element)}
                  variant="outline"
                  disabled={archive.isPending}
                  onClick={() => setTarget(null)}
                >
                  Cancel
                </Button>
              </div>
            </div>
          )}
        </Show>
      </div>
    </SettingsRow>
  )
}
