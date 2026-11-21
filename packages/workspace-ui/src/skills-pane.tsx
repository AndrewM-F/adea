// Plugins › Skills: what is installed on this computer and what can be added, for one scope at a
// time. Every change goes through the plan dialog; nothing here writes on its own. Without a
// desktop runtime (the web app on its own) the tab says so instead of showing an empty list.
import { Alert, AlertDescription } from '@adea-ai/ui/components/ui/alert'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@adea-ai/ui/components/ui/tabs'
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

/** Where a change lands: the scope and, for a project, its folder. */
export type SkillsTarget = Readonly<{ scope: SkillScope; projectRoot?: string }>

/** A project folder the runtime accepts: absolute, with no `..` step. */
export const validProjectRoot = (path: string) =>
  path.startsWith('/') && !path.split('/').includes('..')

export default function SkillsPane(props: { client?: SkillsClientLoader; projectRoot?: string }) {
  const [client] = createSkillsResource(async () => {
    const loaded = await props.client?.()
    return loaded?.available() ? loaded : null
  })
  const [view, setView] = createSignal<'installed' | 'browse'>('installed')
  const [scope, setScope] = createSignal<SkillScope>('global')
  const [projectRoot, setProjectRoot] = createSignal(props.projectRoot ?? '')
  const target = (): SkillsTarget | undefined =>
    scope() === 'global'
      ? { scope: 'global' }
      : validProjectRoot(projectRoot().trim())
        ? { scope: 'project', projectRoot: projectRoot().trim() }
        : undefined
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
          <div class="flex min-w-0 flex-col gap-3" data-skills-scope={scope()}>
            <div class="flex min-w-0 flex-wrap items-end gap-2">
              <ToggleGroup
                attached
                size="sm"
                variant="outline"
                aria-label="Scope"
                value={scope()}
                onChange={(value: string | null) => {
                  if (value === 'global' || value === 'project') setScope(value)
                }}
              >
                <ToggleGroupItem value="global">Global</ToggleGroupItem>
                <ToggleGroupItem value="project">Project</ToggleGroupItem>
              </ToggleGroup>
              <span class="text-xs text-muted-foreground">This computer</span>
            </div>
            <Show when={scope() === 'project'}>
              <FormField
                label="Project folder"
                error={
                  projectRoot().trim() && !target() ? 'Use the full path to the folder.' : undefined
                }
              >
                <Input
                  name="projectRoot"
                  placeholder="/Users/you/project"
                  value={projectRoot()}
                  onChange={(event: Event & { currentTarget: HTMLInputElement }) =>
                    setProjectRoot(event.currentTarget.value)
                  }
                />
              </FormField>
            </Show>
            <Tabs
              value={view()}
              onChange={(value: string) => setView(value === 'browse' ? 'browse' : 'installed')}
            >
              <TabsList aria-label="Skills view">
                <TabsTrigger value="installed">Installed</TabsTrigger>
                <TabsTrigger value="browse">Browse</TabsTrigger>
              </TabsList>
              <TabsContent value="installed">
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
              </TabsContent>
              <TabsContent value="browse">
                <SkillsBrowsePane client={current()} target={target()} onPlan={setRequest} />
              </TabsContent>
            </Tabs>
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
