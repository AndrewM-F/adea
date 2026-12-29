// The window's part of carrying signed-out work into the account at sign-in (the shell's
// `dev-runtime/carry-over.ts` moves the projects and sessions; docs/specs/desktop-auth.md). What is
// left here: the panes, drafts and notes this window keeps per workspace, and the projects' names,
// which live with the account's service.
import { ApiClientError, type AgentHqApiClient } from '@adea-ai/api-client'
import type { Scope } from '@adea-ai/types/dev-runtime'
import type { ProjectSummary } from '@adea-ai/types'
import { moveDevScopeStorage } from '@adea-ai/workspace-ui/account-storage'

import { invoke as bridgeInvoke } from './desktop-bridge'

type Carried = Readonly<{
  moves: readonly Readonly<{ from: Scope; to: Scope; ids: Readonly<Record<string, string>> }>[]
  projects: readonly Readonly<{
    projectId: string
    name: string
    iconKey: string
    sourceKind: 'none' | 'repository'
    accent: ProjectSummary['accent']
    archived: boolean
  }>[]
}>

/** The workspace opens after this long either way; what is left goes on behind it. */
const WAIT_MS = 10_000

/** The service answered, and asking again would get the same answer. */
const isFinal = (error: unknown) =>
  error instanceof ApiClientError &&
  error.status >= 400 &&
  error.status < 500 &&
  ![401, 408, 429].includes(error.status)

/**
 * Finishes a carry for the workspace the shell just selected. Never throws and never holds the
 * workspace back for long: a project the service could not take now is asked for again the next
 * time the workspace opens.
 */
export async function settleCarriedProjects(
  input: Readonly<{
    workspaceId: string
    client: () => Pick<AgentHqApiClient, 'createProject' | 'updateProject' | 'archiveProject'>
    invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>
    waitMs?: number
  }>
): Promise<void> {
  const { workspaceId, invoke = bridgeInvoke } = input
  const settle = async () => {
    const carried = await invoke<Carried>('desktop_identity_carried')
    if (!carried || (carried.moves.length === 0 && carried.projects.length === 0)) return
    for (const move of carried.moves) moveDevScopeStorage(move)
    const made: string[] = []
    const client = carried.projects.length > 0 ? input.client() : undefined
    // One at a time, so the sidebar keeps the order they had.
    for (const project of carried.projects) {
      const { projectId, name, iconKey, sourceKind, accent } = project
      try {
        const { project: created } = await client!.createProject(workspaceId, {
          id: projectId,
          name,
          iconKey,
          sourceKind,
        })
        if (accent && created.accent !== accent)
          await client!.updateProject(workspaceId, projectId, { accent })
        if (project.archived) await client!.archiveProject(workspaceId, projectId)
        made.push(projectId)
      } catch (error) {
        if (isFinal(error)) made.push(projectId)
      }
    }
    await invoke('desktop_identity_carried_settle', { workspaceId, projectIds: made })
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    // An older shell carries nothing and does not know the command.
    settle().catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, input.waitMs ?? WAIT_MS)
    }),
  ])
  clearTimeout(timer)
}
