// Feedback (Nov 28): adding a project took ten seconds before the row appeared, five more before the
// picker closed and five more before the project was selected. With a host that takes the add over
// (`onAddStarted`), the picker closes the moment a folder is picked, the workspace project is
// created beside the bind (never before it), and a folder a removed project still held on this
// device is freed and bound to the new project instead of leaving it without a folder.
import { afterAll, afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

// Outcomes are toasts; record them instead of mounting a toaster.
const TOAST_MODULE = '@adea-ai/ui/components/ui/toast'
const realToastModule = { ...(await import('@adea-ai/ui/components/ui/toast')) }
const warnings: string[] = []
void mock.module(TOAST_MODULE, () => ({
  ...realToastModule,
  toast: {
    ...realToastModule.toast,
    warning: (title: string, options?: { description?: string }) =>
      warnings.push(`${title}: ${options?.description}`),
  },
}))

const { render } = await import('@solidjs/web')
const { ProjectPicker } = await import('../src/sidebar/project-picker')
const { pause } = await import('./until')

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})
type Started = import('../src/sidebar/project-picker').ProjectAddStarted

afterAll(async () => {
  void mock.module(TOAST_MODULE, () => realToastModule)
  await GlobalRegistrator.unregister()
})

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

const settle = () => pause(5)

type Runtime = Readonly<{
  calls: string[]
  execute: (command: DevCommand) => Promise<DevReply>
  releaseImport: () => void
}>

/** A runtime whose first import waits for `releaseImport`; `refuseFirstImport` answers it taken. */
function fakeRuntime(options: { holdImport?: boolean; refuseFirstImport?: boolean } = {}): Runtime {
  const calls: string[] = []
  const gate = Promise.withResolvers<void>()
  if (!options.holdImport) gate.resolve()
  let imports = 0
  let bookmarks = 0
  const execute = async (command: DevCommand): Promise<DevReply> => {
    const base = { schemaVersion: 1 as const, operation: command.operation, requestId: '' }
    const body = command.body as Record<string, unknown>
    if (command.operation === 'dev.project.authorizeRoot') {
      bookmarks += 1
      calls.push(`authorize:${body.absolutePath as string}`)
      return {
        ...base,
        ok: true,
        value: { id: `root-${bookmarks}`, canonicalRoot: body.absolutePath },
      } as DevReply
    }
    if (command.operation === 'dev.project.import') {
      imports += 1
      calls.push(`import:${body.rootBookmarkId as string}`)
      await gate.promise
      if (options.refuseFirstImport && imports === 1)
        return {
          ...base,
          ok: false,
          error: {
            code: 'identity_mismatch',
            retryable: false,
            message: 'a project is already bound to this authorized root',
          },
        } as DevReply
      return { ...base, ok: true, value: { id: body.projectId } } as DevReply
    }
    if (command.operation === 'dev.project.createNew')
      return {
        ...base,
        ok: true,
        value: {
          project: { id: body.projectId },
          workspaceRoot: '/Users/me/Adea/Projects/first',
          commitError: 'Git has no name or email on this machine.',
        },
      } as DevReply
    return { ...base, ok: true, value: { items: [], entries: [], parentPath: '/' } } as DevReply
  }
  return { calls, execute, releaseImport: () => gate.resolve() }
}

async function pickWithFinder(
  runtime: Runtime,
  extra: {
    folder?: string
    onCreateProject?: (
      name: string,
      options?: { id?: string; sourceKind?: string }
    ) => Promise<string>
    releaseBoundRoot?: (root: {
      canonicalRoot: string
      rootBookmarkId?: string
    }) => Promise<{ ok: true } | { ok: false; message: string }>
  } = {}
) {
  const started: Started[] = []
  const closed = { count: 0 }
  const container = document.createElement('div')
  document.body.appendChild(container)
  const dispose = render(
    () => (
      <ProjectPicker
        scope={SCOPE}
        execute={runtime.execute}
        announce={() => undefined}
        pickFolder={async () => extra.folder ?? '/Users/me/Code/site'}
        {...(extra.onCreateProject ? { onCreateProject: extra.onCreateProject } : {})}
        {...(extra.releaseBoundRoot ? { releaseBoundRoot: extra.releaseBoundRoot } : {})}
        onAddStarted={(add) => started.push(add)}
        onImported={() => undefined}
        onClose={() => {
          closed.count += 1
        }}
      />
    ),
    container
  )
  for (let tick = 0; tick < 4; tick += 1) await settle()
  const open = [...document.querySelectorAll('button')].find((button) =>
    /Open in Finder|Open folder…/.test(button.textContent ?? '')
  )!
  open.click()
  for (let tick = 0; tick < 4; tick += 1) await settle()
  return { started, closed, dispose }
}

const item = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((option) =>
    option.textContent?.includes(name)
  )!

describe('Project picker, instant add', () => {
  test('the picker closes and hands the project over before the runtime import answers', async () => {
    const runtime = fakeRuntime({ holdImport: true })
    const created: { name: string; id?: string; sourceKind?: string }[] = []
    const create = Promise.withResolvers<string>()
    const picker = await pickWithFinder(runtime, {
      onCreateProject: (name, options) => {
        created.push({ name, ...options })
        return create.promise
      },
    })
    // Closed and handed over while both the import and the workspace create are still out.
    expect(picker.closed.count).toBe(1)
    expect(picker.started).toHaveLength(1)
    const add = picker.started[0]!
    expect(add).toMatchObject({ name: 'site', existing: false })
    // Side by side: the import was asked for without waiting on the workspace create, under the
    // same client-minted id the create carries, and the create records the repository source.
    expect(runtime.calls).toEqual(['authorize:/Users/me/Code/site', 'import:root-1'])
    expect(created).toEqual([{ name: 'site', id: add.projectId, sourceKind: 'repository' }])
    runtime.releaseImport()
    expect(await add.bound).toEqual({ ok: true, message: 'Added site.' })
    create.resolve(add.projectId)
    expect(await add.created).toBe('created')
    picker.dispose()
  })

  test('a failed workspace create still binds the folder and says it failed', async () => {
    const runtime = fakeRuntime()
    const picker = await pickWithFinder(runtime, {
      folder: '/Users/me/Code/offline',
      onCreateProject: () => Promise.reject(new Error('offline')),
    })
    const add = picker.started[0]!
    expect(await add.created).toBe('failed')
    expect((await add.bound).ok).toBe(true)
    picker.dispose()
  })

  test('adding it again after a lost answer is the same project, bound once', async () => {
    const runtime = fakeRuntime()
    const ids: (string | undefined)[] = []
    const failures: Error[] = [
      new Error('offline'),
      Object.assign(new Error('refused'), { status: 409 }),
    ]
    const again = async () => {
      const picker = await pickWithFinder(runtime, {
        folder: '/Users/me/Code/lost',
        onCreateProject: async (_name, options) => {
          ids.push(options?.id)
          const failure = failures.shift()
          if (failure) throw failure
          return options!.id!
        },
      })
      const add = picker.started[0]!
      expect((await add.bound).ok).toBe(true)
      picker.dispose()
      return add.created
    }
    expect(await again()).toBe('failed')
    expect(await again()).toBe('failed')
    expect(ids[1]).toBe(ids[0]!)
    expect(runtime.calls.filter((call) => call.startsWith('import:'))).toHaveLength(1)
    // Refused, not lost: nothing was made under that id, so the next add is a new one.
    expect(await again()).toBe('created')
    expect(ids[2]).not.toBe(ids[0]!)
  })

  test('a folder a removed project still holds is freed, authorized again and bound', async () => {
    const runtime = fakeRuntime({ refuseFirstImport: true })
    const released: { canonicalRoot: string; rootBookmarkId?: string }[] = []
    const picker = await pickWithFinder(runtime, {
      releaseBoundRoot: async (root) => {
        released.push(root)
        return { ok: true }
      },
    })
    const add = picker.started[0]!
    expect((await add.bound).ok).toBe(true)
    expect(released).toEqual([{ canonicalRoot: '/Users/me/Code/site', rootBookmarkId: 'root-1' }])
    // The release revoked the old bookmark, so the folder is authorized again for the new project.
    expect(runtime.calls).toEqual([
      'authorize:/Users/me/Code/site',
      'import:root-1',
      'authorize:/Users/me/Code/site',
      'import:root-2',
    ])
    picker.dispose()
  })

  test('a folder a listed project holds is not taken, and the add says whose it is', async () => {
    const runtime = fakeRuntime({ refuseFirstImport: true })
    const picker = await pickWithFinder(runtime, {
      releaseBoundRoot: async () => ({
        ok: false,
        message: 'That folder is already the project Site.',
      }),
    })
    expect(await picker.started[0]!.bound).toEqual({
      ok: false,
      message: 'Could not add site: That folder is already the project Site.',
    })
    expect(runtime.calls).toEqual(['authorize:/Users/me/Code/site', 'import:root-1'])
    picker.dispose()
  })

  // A person who never set up Git has no name to commit under, and every worktree session then
  // needs that commit. Only a screen reader was told.
  test('a new project Git could not commit in says why', async () => {
    const picker = await pickWithFinder(fakeRuntime())
    item('New project').click()
    await settle()
    const input = document.querySelector<HTMLInputElement>('input')!
    input.value = 'First'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await settle()
    item('First').click()
    await settle()
    expect((await picker.started.at(-1)!.bound).ok).toBe(true)
    expect(warnings).toEqual([
      'Created First without a first commit: Git has no name or email on this machine.',
    ])
    picker.dispose()
  })
})
