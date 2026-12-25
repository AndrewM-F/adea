import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { ProjectSummary } from '@adea-ai/types'
import { Button } from '@adea-ai/ui/components/ui/button'
import { notifyInfo } from '@adea-ai/app-ui/lib/notify'
import { createEffect, createSignal, Loading, Show } from 'solid-js'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'

// The dialog and the data hooks it pulls in load only when Share is chosen.
const ProjectShareDialog = lazy(
  () => import('./project-share-dialog').then((module) => ({ default: module.ProjectShareDialog })),
  { dismiss: (props) => props.onClose() }
)

/** Where a Share dialog reads and writes: the host's API client and workspace. */
export type ProjectShareContext = Readonly<{
  client: AgentHqApiClient
  currentUserId?: string
  workspaceId: string
}>

/**
 * Open/close state for the project Share dialog. Any surface with a project
 * row (the conventional sidebar today, the shared sidebar next) calls
 * `open(project)` and renders one `ProjectShareHost`.
 */
export function createProjectShare() {
  const [project, setProject] = createSignal<ProjectSummary | null>(null)
  return Object.freeze({
    close: () => setProject(null),
    open: (next: ProjectSummary) => setProject(next),
    project,
  })
}

export type ProjectShare = ReturnType<typeof createProjectShare>

export function ProjectShareHost(
  props: Readonly<{
    context: ProjectShareContext
    /** Set while nobody is signed in: there is no one to share with, so Share offers this. */
    onSignIn?: () => void
    share: ProjectShare
  }>
) {
  createEffect(
    () => (props.share.project() ? props.onSignIn : undefined),
    (signIn) => {
      if (!signIn) return
      props.share.close()
      notifyInfo('Sharing a project needs an ADEA account.', {
        key: 'project-share-error',
        action: () => (
          <Button type="button" variant="outline" size="xs" onClick={() => signIn()}>
            Sign in
          </Button>
        ),
      })
    }
  )
  return (
    <Loading fallback={null}>
      <Show when={props.onSignIn ? null : props.share.project()}>
        {(project) => (
          <ProjectShareDialog
            client={props.context.client}
            currentUserId={props.context.currentUserId}
            onClose={props.share.close}
            open
            project={project()}
            workspaceId={props.context.workspaceId}
          />
        )}
      </Show>
    </Loading>
  )
}
