import { createMemo, createSignal, onCleanup, Show } from 'solid-js'
import { ArrowUp, ChevronDown } from '@lucide/solid'
import { dismissNotice, notifyError, notifyWarning } from '@adea-ai/app-ui/lib/notify'
import { ApiClientError } from '@adea-ai/api-client'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@adea-ai/ui/components/ui/input-group'
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@adea-ai/ui/components/ui/sheet'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'
import type { TaskSummary } from '@adea-ai/types'

import { NamesNeedApprovalError } from '../../../lib/remote-names'
import { remoteTaskActions, type RemoteTaskWorkspace } from '../../../lib/remote-tasks'
import { TaskSelect } from './task-select'

const ADD_NOTICE = 'octy-add-task'
const ADD_FAILED = 'octy-add-task-failed'
const NO_AGENT = 'Unassigned'

// The page load's one draft, so a look at another page loses nothing written. Signing in or out loads
// the page again, which drops it.
const [title, setTitle] = createSignal('')
const [details, setDetails] = createSignal('')
// The form clears its choices while it is taken away, inside its own scope.
const [workspaceChoice, setWorkspaceChoice] = createSignal<string | undefined>(undefined, {
  ownedWrite: true,
})
const [projectChoice, setProjectChoice] = createSignal<string | undefined>(undefined, {
  ownedWrite: true,
})
const [agentChoice, setAgentChoice] = createSignal<string | undefined>(undefined, {
  ownedWrite: true,
})
const [adding, setAdding] = createSignal(false)

/**
 * Adds a task: what to do, and beside it always who does it and where. The workspace's lead starts
 * a task by itself; one given to another agent waits on hold until someone starts it.
 */
export function AddTask(props: {
  workspaces: readonly RemoteTaskWorkspace[]
  /** The list's own workspace and project, which a new task starts in. */
  workspaceId?: string
  projectId?: string
  side: 'bottom' | 'end'
  onAdded: (task: TaskSummary) => void
}) {
  const [choosing, setChoosing] = createSignal(false)
  // Who and where belong to what is written: with nothing written, the next visit starts afresh.
  onCleanup(() => {
    if (title().trim() || details().trim()) return
    setWorkspaceChoice(undefined)
    setProjectChoice(undefined)
    setAgentChoice(undefined)
  })

  const workspace = createMemo(() => {
    const id = workspaceChoice() ?? props.workspaceId
    return props.workspaces.find((entry) => entry.id === id) ?? props.workspaces[0]
  })
  const lead = () => workspace()?.agents.find((agent) => agent.isLead)
  const agent = () => workspace()?.agents.find(({ id }) => id === agentChoice()) ?? lead()
  const project = () => {
    const id = projectChoice() ?? props.projectId
    return workspace()?.projects.find((entry) => entry.id === id)
  }
  const target = () =>
    [agent()?.name ?? NO_AGENT, project()?.name, workspace()?.name].filter(Boolean).join(' · ')

  const start = async (task: TaskSummary) => {
    dismissNotice(ADD_NOTICE)
    try {
      await remoteTaskActions.start(task)
    } catch (error) {
      // Refused by its version: it moved on, so it was started after all.
      if (!(error instanceof ApiClientError && error.status === 409)) offerStart(task)
    }
  }
  /** The task is there already, so adding it again would make a second one. */
  const offerStart = (task: TaskSummary) =>
    notifyWarning('Task added, but not started', {
      key: ADD_NOTICE,
      description: 'It waits on hold.',
      persistent: true,
      action: () => (
        <Button variant="outline" size="sm" onClick={() => void start(task)}>
          Start
        </Button>
      ),
    })

  const add = async () => {
    const [written, more] = [title(), details()]
    const name = written.trim()
    const where = workspace()
    if (!name || !where || adding()) return
    const who = agent()
    const within = project()
    setAdding(true)
    dismissNotice(ADD_FAILED)
    try {
      const { task, started } = await remoteTaskActions.create({
        workspaceId: where.id,
        title: name,
        ...(more.trim() ? { objective: more.trim() } : {}),
        ...(within ? { projectId: within.id } : {}),
        ...(who ? { agent: { id: who.id, isLead: who.isLead } } : {}),
      })
      // What was written meanwhile is the next task.
      if (details() === more) setDetails('')
      if (title() === written) {
        setTitle('')
        setChoosing(false)
      }
      if (!started) offerStart(task)
      props.onAdded(task)
    } catch (error) {
      // Said by the app, not this page: the person may have gone to another.
      notifyError(
        error instanceof NamesNeedApprovalError
          ? error.message
          : 'The task could not be added. Try again.',
        { key: ADD_FAILED }
      )
    } finally {
      setAdding(false)
    }
  }

  return (
    <>
      <form
        class="border-border bg-background border-t px-4 py-3"
        onSubmit={(event) => {
          event.preventDefault()
          void add()
        }}
      >
        <InputGroup>
          <InputGroupInput
            class="min-h-11"
            placeholder="Add a task…"
            aria-label="Add a task"
            maxlength={200}
            value={title()}
            onInput={(event) => setTitle(event.currentTarget.value)}
          />
          <InputGroupAddon align="block-end">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              touchTarget="comfortable"
              class="min-w-0 shrink"
              aria-label={`Who and where: ${target()}`}
              disabled={!workspace()}
              onClick={() => setChoosing(true)}
            >
              <span class="text-muted-foreground min-w-0 truncate">{target()}</span>
              <ChevronDown aria-hidden="true" />
            </Button>
            <ActionButton
              type="submit"
              variant="default"
              size="icon-sm"
              touchTarget="comfortable"
              class="ms-auto"
              tooltip="Add task"
              aria-label="Add task"
              busy={adding()}
              disabled={!title().trim() || !workspace() || adding()}
            >
              <ArrowUp aria-hidden="true" />
            </ActionButton>
          </InputGroupAddon>
        </InputGroup>
      </form>
      <Sheet open={choosing()} onOpenChange={setChoosing}>
        <SheetContent side={props.side}>
          <SheetHeader>
            <SheetTitle>Add a task</SheetTitle>
          </SheetHeader>
          <SheetBody>
            <div class="flex flex-col gap-5">
              <FormField label="Task">
                <Textarea
                  rows={2}
                  maxlength={200}
                  value={title()}
                  onInput={(event) => setTitle(event.currentTarget.value.replaceAll('\n', ' '))}
                />
              </FormField>
              <FormField label="Details">
                <Textarea
                  rows={4}
                  value={details()}
                  onInput={(event) => setDetails(event.currentTarget.value)}
                />
              </FormField>
              <Show when={props.workspaces.length > 1}>
                <TaskSelect
                  label="Workspace"
                  value={workspace()?.id ?? ''}
                  options={props.workspaces.map(({ id, name }) => ({ value: id, label: name }))}
                  onChange={(id) => {
                    setWorkspaceChoice(id)
                    setProjectChoice(undefined)
                    setAgentChoice(undefined)
                  }}
                />
              </Show>
              <TaskSelect
                label="Agent"
                value={agent()?.id ?? ''}
                options={(workspace()?.agents ?? []).map(({ id, name }) => ({
                  value: id,
                  label: name,
                }))}
                onChange={setAgentChoice}
              />
              <TaskSelect
                label="Project"
                value={project()?.id ?? ''}
                options={[
                  { value: '', label: 'No project' },
                  ...(workspace()?.projects ?? []).map(({ id, name }) => ({
                    value: id,
                    label: name,
                  })),
                ]}
                onChange={setProjectChoice}
              />
              <Show when={agent() && !agent()!.isLead ? agent() : undefined}>
                {(chosen) => (
                  <p class="text-muted-foreground text-sm">
                    {lead()?.name ?? 'The lead agent'} starts its own tasks. This one waits on hold
                    until you start it with {chosen().name} on the Kanban board in ADEA.
                  </p>
                )}
              </Show>
            </div>
          </SheetBody>
          <SheetFooter>
            <Button
              touchTarget="comfortable"
              disabled={!title().trim() || adding()}
              onClick={() => void add()}
            >
              Add task
            </Button>
            <div class="pb-safe md:hidden" />
          </SheetFooter>
        </SheetContent>
      </Sheet>
    </>
  )
}
