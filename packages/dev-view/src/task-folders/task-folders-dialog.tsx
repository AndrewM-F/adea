/*
 * Task folders (adea#401): a project's multi-repository tasks. Each task folder is one worktree
 * per chosen repository, all on one task branch, under one folder. The list shows every task as
 * one row with each repository's state; Review adds each repository's change against its base;
 * Open draft MR/PR pushes one repository's branch and opens its request the way Source control
 * does. New task folder previews the exact layout before anything is made. Archive keeps
 * everything; Remove previews first and refuses while any repository has work that is not
 * committed. Loaded on first use.
 */
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import type {
  Repo,
  Scope,
  TaskFolder,
  TaskFolderPlan,
  TaskFolderRemovePlan,
  TaskFolderReview,
} from '@adea-ai/types/dev-runtime'
import { focusWhenDrawn, keepFocusWhile } from '@adea-ai/app-ui/lib/focus-when-drawn'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Checkbox } from '@adea-ai/ui/components/ui/checkbox'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { Input } from '@adea-ai/ui/components/ui/input'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'
import { Heading, Text } from '@adea-ai/ui/components/ui/typography'
import { For, Show, createMemo, createSignal, onSettled, untrack } from 'solid-js'

import { createOutcome } from '../sidebar/dialog-outcome'
import type { Execute } from '../sidebar/runtime-actions'
import {
  blockerSentence,
  diffLabel,
  folderChip,
  formProblem,
  memberChip,
  memberChoices,
  reviewTotals,
  type MemberChoice,
} from './task-folders-model'
import {
  archiveTaskFolder,
  createTaskFolder,
  listProjectRepos,
  listTaskFolders,
  openMemberPullRequest,
  openedSentence,
  planTaskFolder,
  previewTaskFolderRemoval,
  removeTaskFolder,
  reviewTaskFolder,
  type TaskFolderRequest,
} from './task-folders-runtime'

export type TaskFoldersDialogProps = Readonly<{
  runtime: Execute
  scope: Scope
  projectId: string
  projectName: string
  /** The project's worktrees changed: a task folder was made or removed. */
  onWorktreesChanged?: () => void
  onClose: () => void
}>

const shortSha = (sha: string) => sha.slice(0, 8)
const memberKey = (folder: TaskFolder, relativePath: string) => `${folder.id}\u0000${relativePath}`

export function TaskFoldersDialog(props: TaskFoldersDialogProps) {
  const [view, setView] = createSignal<'list' | 'new'>('list')
  const [folders, setFolders] = createSignal<readonly TaskFolder[]>([])
  const [loaded, setLoaded] = createSignal(false)
  const [unread, setUnread] = createSignal(true)
  const [error, setError] = createSignal<string>()
  const [notice, setNotice] = createSignal<string>()
  createNoticeToast(error, { key: 'task-folders-error' })
  createNoticeToast(notice, { key: 'task-folders-notice', tone: 'success' })
  const [busy, setBusy] = createSignal(false)
  const [reviews, setReviews] = createSignal<ReadonlyMap<string, TaskFolderReview>>(new Map())
  const [removal, setRemoval] = createSignal<TaskFolderRemovePlan>()
  /** A member whose Open draft request awaits its confirming second press (it pushes). */
  const [armed, setArmed] = createSignal<string>()
  /** Each opened request's address, kept in its member's row to copy. */
  const [requestUrls, setRequestUrls] = createSignal<ReadonlyMap<string, string>>(new Map())

  // The New task folder form.
  const [repos, setRepos] = createSignal<readonly Repo[]>()
  const [taskName, setTaskName] = createSignal('')
  const [branchName, setBranchName] = createSignal('')
  const [choices, setChoices] = createSignal<readonly MemberChoice[]>([])
  const [plan, setPlan] = createSignal<TaskFolderPlan>()

  const request = (): TaskFolderRequest => ({
    projectId: props.projectId,
    taskName: taskName().trim(),
    ...(branchName().trim() ? { branchName: branchName().trim() } : {}),
    members: choices()
      .filter((choice) => choice.chosen)
      .map((choice) => ({
        repoId: choice.repoId,
        baseRef: choice.baseRef.trim(),
      })),
  })
  const problem = createMemo(() => formProblem(taskName(), choices()))

  const load = async () => {
    const result = await listTaskFolders(props.runtime, props.scope, props.projectId)
    if (result.ok) {
      setFolders(result.value)
      setError(undefined)
    } else setError(result.message)
    // A read that failed is never "no task folders": the first good one decides that.
    setUnread((still) => still && !result.ok)
    setLoaded(true)
    return result.ok ? undefined : result.message
  }
  onSettled(() => void load())

  // Every action disables the buttons while it runs and can redraw or remove the one that was
  // pressed. The keyboard's place goes back to that button, or to what the action left in its place.
  let body: HTMLDivElement | undefined
  let landing: (() => HTMLElement | null | undefined) | undefined
  const find = (selector: string) => body?.querySelector<HTMLElement>(selector)
  const newButton = () => find('[data-dev-task-folder-new]')
  /** A folder's button after its row was drawn again, else the row's first one. */
  const folderButton = (folderId: string, action: string) => () => {
    const row = [...(body?.querySelectorAll<HTMLElement>('[data-dev-task-folder]') ?? [])].find(
      (item) => item.dataset.devTaskFolder === folderId
    )
    return (
      row?.querySelector<HTMLElement>(`[data-action="${action}"]:not(:disabled)`) ??
      row?.querySelector<HTMLElement>('button:not(:disabled)') ??
      newButton()
    )
  }
  const removalQuestion = () => find('[data-dev-task-folder-removal]')
  const holdBusy = keepFocusWhile(setBusy, () => landing?.())

  // Work can outlive the dialog (making worktrees takes a while): its failure is still said.
  const outcome = createOutcome(setError)
  const act = async (work: () => Promise<string | undefined>) => {
    if (busy()) return
    landing = undefined
    holdBusy(true)
    // Cleared first, so the same failure twice toasts twice: a Preview that fails again never
    // looks like it did nothing (adea#401).
    setError(undefined)
    try {
      outcome(await work())
    } finally {
      holdBusy(false)
    }
  }

  const openNew = () =>
    act(async () => {
      setView('new')
      setPlan(undefined)
      setNotice(undefined)
      landing = () => find('#dev-task-folder-name')
      if (repos()) return undefined
      const result = await listProjectRepos(props.runtime, props.scope, props.projectId)
      if (!result.ok) {
        setView('list')
        return result.message
      }
      setRepos(result.value)
      setChoices(memberChoices(result.value))
      return undefined
    })

  // Any change to the form retires its preview, one still being read included: Create only ever
  // makes what was previewed.
  let edits = 0
  const edit = (change: () => void) => {
    edits += 1
    change()
    setPlan(undefined)
  }
  const updateChoice = (repoId: string, patch: Partial<MemberChoice>) =>
    edit(() =>
      setChoices((current) =>
        current.map((choice) => (choice.repoId === repoId ? { ...choice, ...patch } : choice))
      )
    )

  const preview = () =>
    act(async () => {
      const asked = edits
      const result = await planTaskFolder(props.runtime, props.scope, request())
      if (!result.ok) return result.message
      if (asked !== edits) return undefined
      setPlan(result.value)
      // What Create will make is read before Create is reached.
      landing = () => find('[data-dev-task-folder-preview]')
      return undefined
    })

  // Taken now: the work can outlive the dialog.
  const changed = untrack(() => props.onWorktreesChanged)
  const create = (planned: TaskFolderPlan) =>
    act(async () => {
      const result = await createTaskFolder(props.runtime, props.scope, request(), planned.digest)
      changed?.()
      if (!result.ok) {
        setPlan(undefined)
        landing = () => find('[data-dev-task-folder-submit]')
        return result.message
      }
      setNotice(`${result.value.taskName} is ready: ${result.value.members.length} worktrees.`)
      setTaskName('')
      setBranchName('')
      setPlan(undefined)
      setRepos(undefined)
      setView('list')
      landing = newButton
      return load()
    })

  const review = (folder: TaskFolder) =>
    act(async () => {
      const result = await reviewTaskFolder(props.runtime, props.scope, folder)
      if (!result.ok) return result.message
      setReviews((current) => new Map(current).set(folder.id, result.value))
      return undefined
    })

  const archive = (folder: TaskFolder) =>
    act(async () => {
      landing = folderButton(folder.id, 'review')
      const result = await archiveTaskFolder(props.runtime, props.scope, folder)
      await load()
      if (!result.ok) return result.message
      setNotice(`${folder.taskName} is archived. Its worktrees and branches stay as they are.`)
      return undefined
    })

  const previewRemoval = (folder: TaskFolder) =>
    act(async () => {
      const pressed = document.activeElement
      const result = await previewTaskFolderRemoval(props.runtime, props.scope, folder)
      if (!result.ok) return result.message
      setRemoval(result.value)
      // The question opens above the button that asked it, so the keyboard goes up to it.
      focusWhenDrawn(removalQuestion)
      requestAnimationFrame(() => {
        if (document.activeElement === pressed) removalQuestion()?.focus()
      })
      return undefined
    })

  const remove = (planned: TaskFolderRemovePlan) =>
    act(async () => {
      landing = folderButton(planned.taskFolderId, 'remove')
      const result = await removeTaskFolder(props.runtime, props.scope, planned)
      changed?.()
      setRemoval(undefined)
      await load()
      if (!result.ok) return result.message
      setNotice(`${result.value.taskName} was removed. Its branches stay, with every commit.`)
      return undefined
    })

  const openRequest = (folder: TaskFolder, member: TaskFolder['members'][number]) => {
    const key = memberKey(folder, member.relativePath)
    if (armed() !== key) {
      setArmed(key)
      return
    }
    setArmed(undefined)
    if (member.worktreeId === undefined || member.generation === undefined) return
    const target = {
      repoId: member.repoId,
      relativePath: member.relativePath,
      baseRef: member.baseRef,
      worktreeId: member.worktreeId,
      generation: member.generation,
    }
    void act(async () => {
      setNotice(undefined)
      const result = await openMemberPullRequest(props.runtime, props.scope, folder, target)
      if (!result.ok) return result.message
      setNotice(openedSentence(result.value))
      const url = result.value.url
      if (url) setRequestUrls((current) => new Map(current).set(key, url))
      return undefined
    })
  }

  const memberRows = (folder: TaskFolder) => {
    const reviewed = reviews().get(folder.id)
    return folder.members.map((member) => ({
      member,
      diff: reviewed?.members.find((entry) => entry.relativePath === member.relativePath),
    }))
  }

  return (
    <ModalDialog
      open
      onClose={props.onClose}
      title="Task folders"
      description={`${props.projectName} · one branch across several repositories`}
      size="settings"
    >
      {/* The settings-size shell pads only its header band; the body takes the shared
          settings-panel padding and scrolls inside the dialog. */}
      <div
        class="conventional-settings-panel relative flex flex-col gap-4"
        data-dev-task-folders=""
        ref={(element) => {
          body = element
        }}
      >
        <Show
          when={view() === 'new'}
          fallback={
            <Show when={loaded()} fallback={<LoadingBar label="Reading task folders" />}>
              <div class="flex flex-wrap items-center gap-3">
                <Text as="p" tone="muted" class="min-w-0 flex-1">
                  A task folder makes one worktree per repository, all on one branch, side by side
                  in one folder, so a change that spans repositories is worked on and reviewed as
                  one task.
                </Text>
                <Button
                  size="sm"
                  disabled={busy()}
                  data-dev-task-folder-new=""
                  onClick={() => void openNew()}
                >
                  New task folder
                </Button>
              </div>
              <Show
                when={folders().length > 0}
                fallback={
                  <Show
                    when={unread()}
                    fallback={
                      <Text as="p" variant="caption" tone="muted">
                        No task folders in {props.projectName} yet.
                      </Text>
                    }
                  >
                    <Button
                      size="sm"
                      variant="outline"
                      class="self-start"
                      disabled={busy()}
                      onClick={() => void act(load)}
                    >
                      Try again
                    </Button>
                  </Show>
                }
              >
                <ul class="flex flex-col gap-4" aria-label="Task folders">
                  <For each={folders()}>
                    {(folder) => {
                      const chip = folderChip(folder.state)
                      const totals = () => {
                        const reviewed = reviews().get(folder.id)
                        return reviewed ? reviewTotals(reviewed) : undefined
                      }
                      return (
                        <li
                          class="flex flex-col gap-3 rounded-lg border p-4"
                          data-dev-task-folder={folder.id}
                        >
                          <div class="flex flex-wrap items-start gap-3">
                            <div class="flex min-w-0 flex-1 flex-col gap-0.5">
                              <Heading as="h3" size="subsection">
                                <span class="block truncate" title={folder.taskName}>
                                  {folder.taskName}
                                </span>
                              </Heading>
                              <span
                                class="truncate"
                                title={`${folder.branchName} · ${folder.root}`}
                              >
                                <Text as="span" variant="caption" tone="muted">
                                  {folder.branchName} · {folder.root}
                                </Text>
                              </span>
                            </div>
                            <StatusChip tone={chip.tone} label={chip.label} />
                          </div>
                          <Show when={folder.failure}>
                            {(failure) => (
                              <Text as="p" variant="caption" data-task-folder-failure="">
                                {failure()}
                              </Text>
                            )}
                          </Show>
                          <ul
                            class="flex flex-col divide-y"
                            aria-label={`${folder.taskName} repositories`}
                          >
                            <For each={memberRows(folder)}>
                              {(row) => {
                                const status = memberChip(row.member.lifecycle)
                                const key = memberKey(folder, row.member.relativePath)
                                return (
                                  <li class="flex flex-wrap items-center gap-3 py-2">
                                    <span class="flex min-w-0 flex-1 flex-col">
                                      <span
                                        class="truncate font-mono text-sm"
                                        title={row.member.relativePath}
                                      >
                                        {row.member.relativePath}
                                      </span>
                                      <Text as="span" variant="caption" tone="muted">
                                        from {row.member.baseRef} at {shortSha(row.member.baseSha)}
                                        {row.diff ? ` · ${diffLabel(row.diff)}` : ''}
                                      </Text>
                                      <Show when={requestUrls().get(key)}>
                                        {(url) => (
                                          <Text as="span" variant="caption" class="break-all">
                                            {url()}
                                          </Text>
                                        )}
                                      </Show>
                                    </span>
                                    <StatusChip tone={status.tone} label={status.label} />
                                    <Show
                                      when={
                                        row.member.lifecycle === 'ready' && folder.state === 'ready'
                                      }
                                    >
                                      <Button
                                        size="sm"
                                        variant="outline"
                                        disabled={busy()}
                                        aria-label={`${armed() === key ? 'Confirm push' : 'Open draft MR/PR'}: ${row.member.relativePath}`}
                                        onClick={() => openRequest(folder, row.member)}
                                      >
                                        {armed() === key ? 'Confirm push' : 'Open draft MR/PR'}
                                      </Button>
                                    </Show>
                                  </li>
                                )
                              }}
                            </For>
                          </ul>
                          <div role="status" class={totals() ? '' : 'sr-only'}>
                            <Show when={totals()}>
                              {(sum) => (
                                <Text as="p" variant="caption" tone="muted">
                                  {sum().filesChanged === 0
                                    ? 'No changes in any repository yet.'
                                    : `+${sum().added} −${sum().removed} across ${sum().filesChanged} files in ${sum().changedMembers} of ${folder.members.length} repositories.`}
                                </Text>
                              )}
                            </Show>
                          </div>
                          <Show
                            when={removal()?.taskFolderId === folder.id ? removal() : undefined}
                          >
                            {(planned) => (
                              <section
                                class="flex flex-col gap-2 rounded-md border p-3"
                                tabindex={-1}
                                data-dev-task-folder-removal=""
                                aria-label={`Remove ${folder.taskName}`}
                              >
                                <Text as="p">
                                  {planned().blocked
                                    ? 'This task folder cannot be removed yet'
                                    : `Remove ${planned().members.length} worktrees and the task folder?`}
                                </Text>
                                <Text as="div" variant="caption">
                                  <div class="flex flex-col gap-2">
                                    <ul class="flex flex-col gap-1">
                                      <For each={planned().members}>
                                        {(member) => (
                                          <li>
                                            <span class="font-mono">{member.relativePath}</span>:{' '}
                                            {member.blockers.length === 0
                                              ? 'clean, removed.'
                                              : member.blockers.map(blockerSentence).join(' ')}
                                          </li>
                                        )}
                                      </For>
                                    </ul>
                                    <span>
                                      {planned().blocked
                                        ? 'Nothing was removed. Commit or stash that work, then preview again.'
                                        : 'Branches stay, with every commit on them, pushed or not.'}
                                    </span>
                                    <div class="flex flex-wrap gap-2">
                                      <Show when={!planned().blocked}>
                                        <Button
                                          size="sm"
                                          variant="destructive"
                                          disabled={busy()}
                                          onClick={() => void remove(planned())}
                                        >
                                          Remove task folder
                                        </Button>
                                      </Show>
                                      <Button
                                        size="sm"
                                        variant="outline"
                                        disabled={busy()}
                                        onClick={() => {
                                          setRemoval(undefined)
                                          focusWhenDrawn(folderButton(folder.id, 'remove'))
                                        }}
                                      >
                                        {planned().blocked ? 'Close' : 'Cancel'}
                                      </Button>
                                    </div>
                                  </div>
                                </Text>
                              </section>
                            )}
                          </Show>
                          <div class="flex flex-wrap gap-2">
                            <Show when={folder.state === 'ready' || folder.state === 'archived'}>
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={busy()}
                                data-action="review"
                                aria-label={`${reviews().has(folder.id) ? 'Refresh review' : 'Review changes'}: ${folder.taskName}`}
                                onClick={() => void review(folder)}
                              >
                                {reviews().has(folder.id) ? 'Refresh review' : 'Review changes'}
                              </Button>
                            </Show>
                            <Show when={folder.state === 'ready'}>
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={busy()}
                                data-action="archive"
                                aria-label={`Archive ${folder.taskName}`}
                                onClick={() => void archive(folder)}
                              >
                                Archive
                              </Button>
                            </Show>
                            <Show when={folder.state !== 'creating'}>
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={busy()}
                                data-action="remove"
                                aria-label={`Remove… ${folder.taskName}`}
                                onClick={() => void previewRemoval(folder)}
                              >
                                Remove…
                              </Button>
                            </Show>
                          </div>
                        </li>
                      )
                    }}
                  </For>
                </ul>
              </Show>
            </Show>
          }
        >
          <Show when={repos()} fallback={<LoadingBar label="Reading the project's repositories" />}>
            <div class="flex flex-col gap-4" data-dev-task-folder-form="">
              <FormField label="Task name" controlId="dev-task-folder-name">
                <Input
                  id="dev-task-folder-name"
                  value={taskName()}
                  maxlength={80}
                  placeholder="Shared toolbar"
                  onInput={(event) => edit(() => setTaskName(event.currentTarget.value))}
                />
              </FormField>
              <FormField
                label="Branch"
                controlId="dev-task-folder-branch"
                hint="Every repository gets this branch. Leave it empty for adea/ and the task name."
              >
                <Input
                  id="dev-task-folder-branch"
                  value={branchName()}
                  maxlength={200}
                  placeholder="adea/shared-toolbar"
                  onInput={(event) => edit(() => setBranchName(event.currentTarget.value))}
                />
              </FormField>
              <FormField label="Repositories" group>
                <Show
                  when={choices().length > 0}
                  fallback={
                    <Text as="p" variant="caption" tone="muted">
                      {props.projectName} has no git repository on this computer.
                    </Text>
                  }
                >
                  <ul class="flex flex-col gap-2">
                    {/* Keyed by repository: an edited row is a new record, and its field must stay. */}
                    <For each={choices()} keyed={(choice) => choice.repoId}>
                      {(choice) => (
                        <li class="flex flex-wrap items-center gap-3">
                          <Checkbox
                            class="min-w-0 flex-1 basis-40"
                            checked={choice().chosen}
                            onChange={(on: boolean) =>
                              updateChoice(choice().repoId, { chosen: on })
                            }
                            label={choice().name}
                          />
                          <Input
                            class="w-56"
                            value={choice().baseRef}
                            maxlength={256}
                            disabled={!choice().chosen}
                            aria-label={`${choice().name} base branch`}
                            onInput={(event) =>
                              updateChoice(choice().repoId, {
                                baseRef: event.currentTarget.value,
                              })
                            }
                          />
                        </li>
                      )}
                    </For>
                  </ul>
                </Show>
              </FormField>
              <Show when={plan()}>
                {(planned) => (
                  <section
                    aria-label="Preview"
                    class="flex flex-col gap-2 rounded-lg border p-4"
                    tabindex={-1}
                    data-dev-task-folder-preview=""
                  >
                    <Heading as="h3" size="subsection">
                      Preview
                    </Heading>
                    <Text as="p" variant="caption" tone="muted" class="break-all">
                      In {planned().root}, on {planned().members[0]?.branchName}
                    </Text>
                    <ul class="flex flex-col gap-1">
                      <For each={planned().members}>
                        {(member) => (
                          <li class="flex flex-wrap gap-2 text-sm">
                            <span class="font-mono">{member.relativePath}</span>
                            <Text as="span" variant="caption" tone="muted">
                              from {member.baseRef} at {shortSha(member.baseSha)}
                            </Text>
                          </li>
                        )}
                      </For>
                    </ul>
                    <Text as="p" variant="caption" tone="muted">
                      If one repository fails, ADEA removes the worktrees it made and leaves nothing
                      behind.
                    </Text>
                  </section>
                )}
              </Show>
              <div class="flex flex-wrap gap-2">
                <Show
                  when={plan()}
                  fallback={
                    <Button
                      size="sm"
                      disabled={busy() || problem() !== undefined}
                      data-dev-task-folder-submit=""
                      onClick={() => void preview()}
                    >
                      Preview
                    </Button>
                  }
                >
                  {(planned) => (
                    <Button size="sm" disabled={busy()} onClick={() => void create(planned())}>
                      Create task folder
                    </Button>
                  )}
                </Show>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy()}
                  onClick={() => {
                    setView('list')
                    setPlan(undefined)
                    focusWhenDrawn(newButton)
                  }}
                >
                  Back
                </Button>
              </div>
              <Show when={problem()}>
                {(message) => (
                  <Text as="p" variant="caption" tone="muted">
                    {message()}
                  </Text>
                )}
              </Show>
            </div>
          </Show>
        </Show>
      </div>
    </ModalDialog>
  )
}
