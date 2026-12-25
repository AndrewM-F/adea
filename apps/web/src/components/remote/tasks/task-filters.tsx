import { For } from 'solid-js'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@adea-ai/ui/components/ui/sheet'
import { ToggleGroup, ToggleGroupItem } from '@adea-ai/ui/components/ui/toggle-group'
import {
  TASK_OVERVIEW_FILTERS,
  TASK_OVERVIEW_STATUS_LABELS,
  type TaskOverviewQuery,
  type TaskOverviewStatus,
} from '@adea-ai/workspace-ui/task-overview-model'
import { TaskStatusRing } from '@adea-ai/workspace-ui/task-status-ring'

import type { RemoteTaskScope, RemoteTaskWorkspace } from '../../../lib/remote-tasks'
import { TaskSelect } from './task-select'

export type TaskFilterState = Readonly<{ query: TaskOverviewQuery; scope: RemoteTaskScope }>

/** Agents or projects of the chosen workspace, or of all of them named with theirs. */
function namedAcross(
  workspaces: readonly RemoteTaskWorkspace[],
  workspaceId: string | undefined,
  rows: (workspace: RemoteTaskWorkspace) => readonly Readonly<{ id: string; name: string }>[]
) {
  const shown = workspaces.filter(({ id }) => workspaceId === undefined || id === workspaceId)
  return shown
    .flatMap((workspace) =>
      rows(workspace).map(({ id, name }) => ({
        value: id,
        label: shown.length > 1 ? `${name} · ${workspace.name}` : name,
      }))
    )
    .toSorted((a, b) => a.label.localeCompare(b.label))
}

/** Sort and filters: what shows first, and which statuses, workspace, project and agent. */
export function TaskFilters(props: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** From the bottom on a phone, from the end edge in a wider window. */
  side: 'bottom' | 'end'
  workspaces: readonly RemoteTaskWorkspace[]
  state: TaskFilterState
  onChange: (state: TaskFilterState) => void
  onReset: () => void
}) {
  const setQuery = (change: Partial<TaskOverviewQuery>) =>
    props.onChange({ ...props.state, query: { ...props.state.query, ...change } })
  const setProject = (projectId: string) => {
    const { projectId: _previous, ...query } = props.state.query
    props.onChange({ ...props.state, query: projectId ? { ...query, projectId } : query })
  }
  // A project or agent of another workspace would match nothing.
  const setWorkspace = (workspaceId: string) => {
    const { projectId: _previous, ...query } = props.state.query
    props.onChange({ query, scope: workspaceId ? { workspaceId } : {} })
  }
  const setAgent = (agentId: string) => {
    const { agentId: _previous, ...scope } = props.state.scope
    props.onChange({ ...props.state, scope: agentId ? { ...scope, agentId } : scope })
  }
  const agents = () =>
    namedAcross(props.workspaces, props.state.scope.workspaceId, ({ agents: rows }) => rows)
  const projects = () =>
    namedAcross(props.workspaces, props.state.scope.workspaceId, ({ projects: rows }) => rows)
  return (
    <Sheet open={props.open} onOpenChange={(open) => props.onOpenChange(open)}>
      <SheetContent side={props.side}>
        <SheetHeader>
          <SheetTitle>Sort and filter</SheetTitle>
        </SheetHeader>
        <SheetBody>
          <div class="flex flex-col gap-5">
            <div class="flex flex-col gap-2">
              <span class="text-sm font-medium">Sort by</span>
              <ToggleGroup
                aria-label="Sort by"
                attached
                value={props.state.query.sort}
                onChange={(value: string | null) =>
                  (value === 'priority' || value === 'recent') && setQuery({ sort: value })
                }
              >
                <ToggleGroupItem class="min-h-11 flex-1" value="priority">
                  Priority
                </ToggleGroupItem>
                <ToggleGroupItem class="min-h-11 flex-1" value="recent">
                  Recent
                </ToggleGroupItem>
              </ToggleGroup>
            </div>
            <div class="flex flex-col gap-2">
              <span class="text-sm font-medium">Status</span>
              <ToggleGroup
                aria-label="Status"
                multiple
                class="flex-wrap"
                value={[...props.state.query.statuses]}
                onChange={(value: string[]) =>
                  setQuery({ statuses: new Set(value as TaskOverviewStatus[]) })
                }
              >
                <For each={TASK_OVERVIEW_FILTERS}>
                  {(status) => (
                    <ToggleGroupItem class="min-h-11" value={status}>
                      <TaskStatusRing kind={status} size="sm" />
                      {TASK_OVERVIEW_STATUS_LABELS[status]}
                    </ToggleGroupItem>
                  )}
                </For>
              </ToggleGroup>
            </div>
            <TaskSelect
              label="Workspace"
              value={props.state.scope.workspaceId ?? ''}
              options={[
                { value: '', label: 'All workspaces' },
                ...props.workspaces.map(({ id, name }) => ({ value: id, label: name })),
              ]}
              onChange={setWorkspace}
            />
            <TaskSelect
              label="Project"
              value={props.state.query.projectId ?? ''}
              options={[{ value: '', label: 'All projects' }, ...projects()]}
              onChange={setProject}
            />
            <TaskSelect
              label="Agent"
              value={props.state.scope.agentId ?? ''}
              options={[{ value: '', label: 'All agents' }, ...agents()]}
              onChange={setAgent}
            />
          </div>
        </SheetBody>
        <SheetFooter>
          <Button variant="outline" touchTarget="comfortable" onClick={() => props.onReset()}>
            Reset
          </Button>
          <Button touchTarget="comfortable" onClick={() => props.onOpenChange(false)}>
            Show tasks
          </Button>
          <div class="pb-safe md:hidden" />
        </SheetFooter>
      </SheetContent>
    </Sheet>
  )
}
