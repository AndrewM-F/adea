// Plugins › Skills: what is installed on this computer (Installed) and what can be added
// (Discover), for one scope at a time. The Plugins dialog picks the view with its own tabs and
// holds the scope, so switching views keeps it. Every change goes through the plan dialog; nothing
// here writes on its own. Without a desktop runtime (the web app on its own) the view says so
// instead of showing an empty list.
import { Alert, AlertDescription } from '@adea-ai/ui/components/ui/alert'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { Input } from '@adea-ai/ui/components/ui/input'
import { ToggleGroup, ToggleGroupItem } from '@adea-ai/ui/components/ui/toggle-group'
import type { SkillsClient } from '@adea-ai/dev-view/skills-client'
import type { SkillPlanRequest, SkillScope } from '@adea-ai/types/dev-runtime'
import { Show, createSignal } from 'solid-js'

import SkillsBrowsePane from './skills-browse-pane'
import SkillsInstalledPane from './skills-installed-pane'
import { skillsErrorCopy } from './skills-model'
import SkillsPlanDialog from './skills-plan-dialog'
import { createSkillsResource } from './skills-resource'

export type SkillsClientLoader = () => Promise<SkillsClient | undefined>

/** Which half of Skills is showing: the directory, or what is on this computer. */
type SkillsView = 'discover' | 'installed'

/** Where a change lands: the scope and, for a project, its folder. */
export type SkillsTarget = Readonly<{ scope: SkillScope; projectRoot?: string }>

/** A project folder the runtime accepts: absolute, with no `..` step. */
export const validProjectRoot = (path: string) =>
  path.startsWith('/') && !path.split('/').includes('..')

export default function SkillsPane(props: {
  client?: SkillsClientLoader
  view: SkillsView
  /** The scope, when the host keeps it across views; otherwise the pane keeps its own. */
  scope?: SkillScope
  onScopeChange?: (scope: SkillScope) => void
  projectRoot?: string
  onProjectRootChange?: (projectRoot: string) => void
}) {
  const [client] = createSkillsResource(async () => {
    const loaded = await props.client?.()
    return loaded?.available() ? loaded : null
  })
  const [ownScope, setOwnScope] = createSignal<SkillScope>('global')
  const [ownProjectRoot, setOwnProjectRoot] = createSignal('')
  const scope = () => props.scope ?? ownScope()
  const setScope = (value: SkillScope) =>
    props.onScopeChange ? props.onScopeChange(value) : setOwnScope(value)
  const projectRoot = () => props.projectRoot ?? ownProjectRoot()
  const setProjectRoot = (value: string) =>
    props.onProjectRootChange ? props.onProjectRootChange(value) : setOwnProjectRoot(value)
  const target = (): SkillsTarget | undefined =>
    scope() === 'global'
      ? { scope: 'global' }
      : validProjectRoot(projectRoot().trim())
        ? { scope: 'project', projectRoot: projectRoot().trim() }
        : undefined
  const folderInvalid = () => !!projectRoot().trim() && !target()
  const [request, setRequest] = createSignal<SkillPlanRequest>()
  // Bumped after a change is applied, so the installed list reads the disk again.
  const [version, setVersion] = createSignal(0)

  return (
    <Show
      when={!client.loading}
      fallback={<EmptyDescription role="status">Loading skills…</EmptyDescription>}
    >
      <Show
        when={client()}
        fallback={
          <Alert variant="info" data-skills-state="needs-desktop">
            <AlertDescription>{skillsErrorCopy('unavailable')}</AlertDescription>
          </Alert>
        }
      >
        {(current) => (
          <div
            class="flex min-w-0 flex-col gap-3"
            data-skills-scope={scope()}
            data-skills-view={props.view}
          >
            <div class="flex min-w-0 flex-wrap items-center gap-2">
              <ToggleGroup
                attached
                size="sm"
                variant="outline"
                aria-label="Install for"
                value={scope()}
                onChange={(value: string | null) => {
                  if (value === 'global' || value === 'project') setScope(value)
                }}
              >
                <ToggleGroupItem value="global">Global</ToggleGroupItem>
                <ToggleGroupItem value="project">Project</ToggleGroupItem>
              </ToggleGroup>
              <Show
                when={scope() === 'project'}
                fallback={<span class="text-xs text-muted-foreground">This computer</span>}
              >
                <div class="flex min-w-0 flex-1 flex-col gap-1 sm:max-w-md">
                  <Input
                    name="projectRoot"
                    aria-label="Project folder"
                    aria-invalid={folderInvalid() ? 'true' : undefined}
                    placeholder="/Users/you/project"
                    value={projectRoot()}
                    onChange={(event: Event & { currentTarget: HTMLInputElement }) =>
                      setProjectRoot(event.currentTarget.value)
                    }
                  />
                  <Show when={folderInvalid()}>
                    <p class="text-xs text-destructive" role="alert">
                      Use the full path to the folder.
                    </p>
                  </Show>
                </div>
              </Show>
            </div>
            <Show
              when={props.view === 'installed'}
              fallback={
                <SkillsBrowsePane client={current()} target={target()} onPlan={setRequest} />
              }
            >
              <Show
                when={target()}
                fallback={
                  <EmptyDescription role="status">Choose a project folder.</EmptyDescription>
                }
              >
                {(where) => (
                  <SkillsInstalledPane
                    client={current()}
                    target={where()}
                    version={version()}
                    onPlan={setRequest}
                  />
                )}
              </Show>
            </Show>
            <Show when={request()}>
              {(planned) => (
                <SkillsPlanDialog
                  client={current()}
                  request={planned()}
                  onClose={() => setRequest(undefined)}
                  onApplied={() => setVersion((value) => value + 1)}
                />
              )}
            </Show>
          </div>
        )}
      </Show>
    </Show>
  )
}
