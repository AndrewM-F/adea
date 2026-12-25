// Plugins › Skills: what is installed on this computer (Installed) and what can be added
// (Discover), for one scope at a time. The Plugins dialog picks the view with its own tabs and
// holds the scope, so switching views keeps it. Every change goes through the plan dialog; nothing
// here writes on its own. Without a desktop runtime (the web app on its own) the view says so
// instead of showing an empty list.
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { Empty, EmptyDescription, EmptyHeader } from '@adea-ai/ui/components/ui/empty'
import { FieldError } from '@adea-ai/ui/components/ui/field'
import { ToggleGroup, ToggleGroupItem } from '@adea-ai/ui/components/ui/toggle-group'
import { PathPicker, type PathBrowse } from '@adea-ai/dev-view/path-picker'
import type { SkillsClient } from '@adea-ai/dev-view/skills-client'
import type { SkillPlanRequest, SkillScope } from '@adea-ai/types/dev-runtime'
import { Show, createSignal, createUniqueId } from 'solid-js'

import SkillsBrowsePane from './skills-browse-pane'
import SkillsInstalledPane from './skills-installed-pane'
import { skillsErrorCopy } from './skills-model'
import SkillsPlanDialog from './skills-plan-dialog'
import { createAsyncResource } from '@adea-ai/state/async-resource'

export type SkillsClientLoader = () => Promise<SkillsClient | undefined>

/** Which half of Skills is showing: the directory, or what is on this computer. */
type SkillsView = 'discover' | 'installed'

/** Where a change lands: the scope and, for a project, its folder. */
export type SkillsTarget = Readonly<{ scope: SkillScope; projectRoot?: string }>

/** Where the Skills path fields list folders and the native panel picks one, when the host has them. */
export type SkillsPathSources = Readonly<{
  browse?: PathBrowse
  pickFolder?: () => Promise<string | null | undefined>
}>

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
  /** Folder typeahead and the native picker for the project folder and a local source. */
  paths?: SkillsPathSources
}) {
  const [client] = createAsyncResource(async () => {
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
  // What the folder field shows while it is typed in; the folder applies on Enter, a pick or blur,
  // as the plain field's change event did, so the lists do not reload on every keystroke.
  const [draftRoot, setDraftRoot] = createSignal<string>()
  const applyProjectRoot = (value: string) => {
    setDraftRoot(undefined)
    setProjectRoot(value)
  }
  const target = (): SkillsTarget | undefined =>
    scope() === 'global'
      ? { scope: 'global' }
      : validProjectRoot(projectRoot().trim())
        ? { scope: 'project', projectRoot: projectRoot().trim() }
        : undefined
  const folderErrorId = `skills-folder-error-${createUniqueId()}`
  const folderInvalid = () => !!projectRoot().trim() && !target()
  const [request, setRequest] = createSignal<SkillPlanRequest>()
  // Bumped after a change is applied, so the installed list reads the disk again.
  const [version, setVersion] = createSignal(0)

  return (
    <Show when={!client.loading} fallback={<LoadingBar label="Loading skills" />}>
      <Show
        when={client()}
        fallback={
          <Empty data-skills-state="needs-desktop">
            <EmptyHeader>
              <EmptyDescription>{skillsErrorCopy('unavailable')}</EmptyDescription>
            </EmptyHeader>
          </Empty>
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
                  {/* The shared path field: a typed `/` or `~/` lists folders, Browse picks one. */}
                  <PathPicker
                    name="projectRoot"
                    aria-label="Project folder"
                    aria-invalid={folderInvalid() ? 'true' : undefined}
                    aria-describedby={folderInvalid() ? folderErrorId : undefined}
                    placeholder="/Users/you/project"
                    value={draftRoot() ?? projectRoot()}
                    onValueChange={setDraftRoot}
                    onCommit={applyProjectRoot}
                    onBlur={() => {
                      const draft = draftRoot()
                      if (draft !== undefined) applyProjectRoot(draft)
                    }}
                    {...(props.paths?.browse ? { browse: props.paths.browse } : {})}
                    {...(props.paths?.pickFolder ? { pick: props.paths.pickFolder } : {})}
                  />
                  <Show when={folderInvalid()}>
                    <FieldError match id={folderErrorId}>
                      <span class="text-destructive">Use the full path to the folder.</span>
                    </FieldError>
                  </Show>
                </div>
              </Show>
            </div>
            <Show
              when={props.view === 'installed'}
              fallback={
                <SkillsBrowsePane
                  client={current()}
                  target={target()}
                  onPlan={setRequest}
                  {...(props.paths ? { paths: props.paths } : {})}
                />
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
