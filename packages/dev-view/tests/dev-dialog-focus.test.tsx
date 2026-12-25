// Dialogs whose buttons are disabled, replaced or removed by their own action: the keyboard's place
// goes to what the action left behind, never back to the top of the dialog.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { TaskFoldersDialog } = await import('../src/task-folders/task-folders-dialog')
const { ProjectActionsDialog } = await import('../src/project-actions/project-actions-dialog')
const { PlacementDialog } = await import('../src/sidebar/placement-dialog')
const { DevConfirmDialog } = await import('../src/sidebar/dev-nav-dialogs')
const { AddFolderDialog } = await import('../src/sidebar/add-folder-dialog')
const { NewWorktreePopover } = await import('../src/sidebar/new-worktree-popover')
const { ProjectPicker } = await import('../src/sidebar/project-picker')
const { until } = await import('./until')

let cleanup: (() => void) | undefined
afterEach(() => {
  cleanup?.()
  cleanup = undefined
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

type Command = { operation: string; body: Record<string, unknown> }
type Reply = (command: Command) => unknown

function mount(view: () => ReturnType<typeof TaskFoldersDialog>) {
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(view, container)
  cleanup = () => {
    dispose()
    container.remove()
  }
}
const runtime = (reply: Reply) =>
  ({
    execute: async (command: Command) => {
      const value = reply(command)
      return value === undefined
        ? { ok: false, error: { code: 'invalid_state', retryable: false, message: 'no' } }
        : { ok: true, value }
    },
  }) as never

const button = (name: string) =>
  [...document.querySelectorAll('button')].find((item) => item.textContent?.trim() === name)
const active = () => document.activeElement as HTMLElement | null
async function press(name: string) {
  await until(() => button(name) !== undefined && !button(name)!.disabled, `the ${name} button`)
  button(name)!.focus()
  button(name)!.click()
}

test('Task folders: making, reviewing, archiving and removing one keeps the place', async () => {
  const sha = 'a'.repeat(40)
  const member = { repoId: 'r1', relativePath: 'one', baseRef: 'main', branchName: 'adea/a' }
  let folder: Record<string, unknown> | undefined
  const made = (state: string) => ({
    id: 'f1',
    projectId: 'p',
    taskName: 'Alpha',
    taskSlug: 'alpha',
    branchName: 'adea/a',
    root: '/tasks/alpha',
    state,
    members: [{ ...member, baseSha: sha, worktreeId: 'w1', generation: 1, lifecycle: 'ready' }],
    version: 1,
    createdAt: '',
    updatedAt: '',
  })
  const host = runtime(({ operation }) => {
    switch (operation) {
      case 'dev.taskFolder.list':
        return { items: folder ? [folder] : [] }
      case 'dev.repo.list':
        return {
          items: [
            {
              id: 'r1',
              scope,
              kind: 'git',
              lifecycle: 'ready',
              canonicalRoot: '/code/one',
              defaultRef: 'refs/heads/main',
              projectIds: ['p'],
              version: 1,
            },
          ],
        }
      case 'dev.taskFolder.plan':
        return {
          projectId: 'p',
          taskSlug: 'alpha',
          root: '/tasks/alpha',
          members: [{ ...member, baseSha: sha }],
          digest: 'b'.repeat(64),
        }
      case 'dev.taskFolder.create':
        return (folder = made('ready'))
      case 'dev.taskFolder.archive':
        return (folder = made('archived'))
      case 'dev.taskFolder.removePreview':
        return {
          taskFolderId: 'f1',
          version: 1,
          blocked: false,
          members: [{ repoId: 'r1', relativePath: 'one', worktreeId: 'w1', blockers: [] }],
          digest: 'c'.repeat(64),
        }
      case 'dev.taskFolder.remove':
        folder = undefined
        return made('removed')
      default:
        return undefined
    }
  })
  mount(() => (
    <TaskFoldersDialog
      runtime={host}
      scope={scope}
      projectId="p"
      projectName="One"
      onClose={() => undefined}
    />
  ))
  await press('New task folder')
  await until(() => active()?.id === 'dev-task-folder-name', 'the Task name field to have focus')
  await press('Back')
  await until(() => active() === button('New task folder'), 'New task folder to have focus')
  await press('New task folder')
  await until(() => active()?.id === 'dev-task-folder-name', 'the Task name field to have focus')
  const name = active() as HTMLInputElement
  name.value = 'Alpha'
  name.dispatchEvent(new Event('input', { bubbles: true }))
  await press('Preview')
  await until(() => active()?.getAttribute('aria-label') === 'Preview', 'the preview to have focus')
  await press('Create task folder')
  await until(() => active() === button('New task folder'), 'New task folder to have focus')
  // The rows are drawn again after an archive, and the Archive button is not in the new one.
  await press('Archive')
  await until(
    () => active()?.getAttribute('aria-label') === 'Review changes: Alpha',
    "the archived folder's Review to have focus"
  )
  await press('Remove…')
  await until(
    () => active()?.getAttribute('aria-label') === 'Remove Alpha',
    'the removal preview to have focus'
  )
  await press('Cancel')
  await until(() => active() === button('Remove…'), 'Remove… to have focus')
  await press('Remove…')
  await press('Remove task folder')
  await until(() => active() === button('New task folder'), 'New task folder to have focus')
})

test('Project actions: the keyboard stays on the run button from Approve to Stop and back', async () => {
  let approval = 'required'
  let state: string | undefined
  const set = () => ({
    worktreeId: 'w1',
    projectId: 'p',
    repoId: 'r1',
    manifest: { state: 'valid', version: 1, digest: 'd'.repeat(64) },
    actions: [
      {
        id: 'dev',
        label: 'Dev server',
        kind: 'dev',
        argv: ['serve'],
        cwd: '',
        envKeys: [],
        digest: 'e'.repeat(64),
        approval,
        isDefault: true,
        disabled: false,
      },
    ],
    overrides: { defaultActionIds: [], disabledActionIds: [], worktreeSetup: 'repository' },
  })
  const run = () => ({
    id: 'run1',
    worktreeId: 'w1',
    actionId: 'dev',
    actionDigest: 'e'.repeat(64),
    label: 'Dev server',
    kind: 'dev',
    state,
    startedAt: '2026-01-01T00:00:00.000Z',
    truncated: false,
    log: '',
  })
  const host = runtime(({ operation }) => {
    switch (operation) {
      case 'dev.action.list':
        return set()
      case 'dev.action.runs':
        return state ? [run()] : []
      case 'dev.action.approve':
        approval = 'approved'
        return set()
      case 'dev.action.run':
        state = 'running'
        return run()
      case 'dev.action.cancel':
        state = 'cancelled'
        return run()
      default:
        return undefined
    }
  })
  mount(() => (
    <ProjectActionsDialog
      runtime={host}
      scope={scope}
      target={{ worktreeId: 'w1', generation: 1 } as never}
      label="One"
      onClose={() => undefined}
    />
  ))
  await press('Approve and run')
  await until(() => button('Stop') !== undefined, 'the run to start')
  expect(active()?.textContent?.trim()).toBe('Stop')
  await press('Stop')
  await until(() => button('Run again') !== undefined, 'the run to stop')
  expect(active()?.textContent?.trim()).toBe('Run again')
})

const otherProject = () =>
  document.querySelector<HTMLSelectElement>('select[aria-label="Project on Rack"]')

test('Choose a machine: a start that fails puts the keyboard back on Compare machines', async () => {
  const host = runtime(({ operation, body }) => {
    if (operation === 'dev.peer.worktrees')
      return {
        items: [
          {
            id: `${String(body.machineId)}-checkout`,
            projectId: body.projectId,
            kind: 'primary',
            archived: false,
            lifecycle: 'ready',
            canonicalRoot: '/code/one',
          },
        ],
      }
    if (operation === 'dev.peer.placementPlan')
      return {
        placementId: 'placement',
        selected: { machineId: 'm2', reasons: [] },
        ranked: [{ machineId: 'm2', reasons: ['LOAD'] }],
        excluded: [],
      }
    return undefined
  })
  mount(() => (
    <PlacementDialog
      runtime={host}
      scope={scope}
      reference={{ machineId: 'm1', projectId: 'p', projectName: 'One' }}
      initialMode="local"
      machines={[
        { id: 'm1', title: 'Desk', projects: [{ id: 'p', name: 'One' }] },
        { id: 'm2', title: 'Rack', projects: [{ id: 'p', name: 'One' }] },
      ]}
      onPlaced={async () => undefined}
      onClose={() => undefined}
    />
  ))
  await until(() => otherProject() !== null, 'the project field')
  const project = otherProject()!
  project.value = 'p'
  project.dispatchEvent(new Event('change', { bubbles: true }))
  await press('Compare machines')
  await press('Start session')
  await until(() => button('Start session') === undefined, 'the refused start')
  await until(() => active() === button('Compare machines'), 'Compare machines to have focus')
})

/** A refusal that arrives after the browser has moved focus off the disabled button. */
async function refusedPress(name: string, refuse: () => (message: string) => void) {
  await press(name)
  await until(() => button(name)?.disabled === true, `${name} to be disabled`)
  document.querySelector<HTMLElement>('[role="dialog"], [role="alertdialog"]')!.focus()
  refuse()('It was refused.')
  await until(() => active() === button(name), `${name} to have focus again`)
}

test('A refused action gives the keyboard back to the button that asked', async () => {
  let refuse: ((message: string) => void) | undefined
  const refusal = () =>
    new Promise<string>((resolve) => {
      refuse = resolve
    })
  mount(() => (
    <DevConfirmDialog
      title="Delete one?"
      description="Its folder goes."
      confirmLabel="Delete worktree"
      onConfirm={refusal}
      onClose={() => undefined}
    />
  ))
  await refusedPress('Delete worktree', () => refuse!)
  cleanup?.()
  mount(() => (
    <AddFolderDialog
      projectName="One"
      machines={[]}
      addLocal={refusal}
      addRoot={refusal}
      addRemotePath={refusal}
      onClose={() => undefined}
    />
  ))
  await press('Choose folder…')
  await until(() => button('Working…')?.disabled === true, 'the folder to be added')
  document.querySelector<HTMLElement>('[role="dialog"]')!.focus()
  refuse!('It was refused.')
  await until(() => active() === button('Choose folder…'), 'Choose folder… to have focus again')
  cleanup?.()
  mount(() => (
    <NewWorktreePopover
      open
      onOpenChange={() => undefined}
      target={() => ({ projectName: 'One', suggestedName: 'adea/one', baseRefs: ['main'] })}
      onSubmit={refusal}
    >
      <span />
    </NewWorktreePopover>
  ))
  await refusedPress('Create worktree', () => refuse!)
})

const field = () => document.querySelector<HTMLInputElement>('[role="dialog"] input')!

test('Add project: a folder that could not be added leaves the keyboard in the field', async () => {
  let refuse: (() => void) | undefined
  mount(() => (
    <ProjectPicker
      scope={scope}
      execute={
        (async ({ operation }: Command) => {
          if (operation === 'dev.project.authorizeRoot')
            await new Promise<void>((resolve) => {
              refuse = resolve
            })
          return operation === 'dev.project.authorizeRoot'
            ? { ok: false, error: { code: 'unavailable', retryable: true, message: 'No.' } }
            : { ok: true, value: { items: [], entries: [], parentPath: '/code' } }
        }) as never
      }
      announce={() => undefined}
      initialQuery="/code/one"
      onImported={() => undefined}
      onClose={() => undefined}
    />
  ))
  await until(() => active() === field(), 'the field to have focus')
  await until(() => {
    if (refuse) return true
    field().dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    )
    return false
  }, 'Enter to add the folder')
  await until(() => field().disabled && refuse !== undefined, 'the folder to be added')
  document.querySelector<HTMLElement>('[role="dialog"]')!.focus()
  refuse!()
  await until(() => !field().disabled, 'the refusal')
  await until(() => active() === field(), 'the field to have focus again')
})
