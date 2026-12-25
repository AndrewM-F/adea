// A commit or push acts on what the pane showed when it was pressed: it stops when a step before it
// failed or the pane moved to another worktree or branch, and never clears a message typed since.
// The DOM is registered before the components load because Solid's browser build decides what it
// is when imported.
import { afterAll, afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevRuntimeService } from '../src/platform'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { SourceControlPane } = await import('../src/source-control/source-control-pane')
const { promisesSettled, until } = await import('./until')

beforeEach(() => jest.useFakeTimers())

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const rootIdentity = { mtimeNs: '1', size: '1' }
type Command = { operation: string; body: Record<string, unknown> }
type Reply = { ok: true; value: unknown } | { ok: false; error: unknown }

/** An item of the menu that is open, by its label. */
const menuItem = (label: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (entry) => entry.textContent?.trim() === label
  )

/** Two worktrees with one staged and one unstaged file each; `answer` may take over a command. */
function world(answer: (command: Command) => Promise<Reply> | Reply | undefined = () => undefined) {
  const calls: Command[] = []
  const branches: Record<string, string> = { 'wt-a': 'branch-a', 'wt-b': 'branch-b' }
  const runtime = {
    state: () => ({ status: 'ready' }),
    preferenceScope: () => scope,
    execute: async (command: Command): Promise<Reply> => {
      calls.push(command)
      const own = await answer(command)
      if (own) return own
      const worktreeId = command.body.worktreeId as string
      switch (command.operation) {
        case 'dev.worktree.list':
          return {
            ok: true,
            value: {
              items: ['wt-a', 'wt-b'].map((id) => ({
                id,
                repoId: 'repo',
                generation: 1,
                lifecycle: 'ready',
                archived: false,
                rootIdentity,
                headRef: `refs/heads/${branches[id]}`,
              })),
            },
          }
        case 'dev.git.status':
          return {
            ok: true,
            value: {
              worktreeId,
              headRef: branches[worktreeId],
              headSha: 'a'.repeat(40),
              indexSha: 'b'.repeat(64),
              ahead: 1,
              behind: 0,
              entries: [
                ['staged.ts', 'M', '.'],
                ['edited.ts', '.', 'M'],
              ].map(([relativePath, staged, unstaged]) => ({
                path: { worktreeId, rootIdentity, relativePath },
                staged,
                unstaged,
                untracked: false,
              })),
            },
          }
        case 'dev.git.history':
          return { ok: true, value: { items: [] } }
        case 'dev.git.stage':
        case 'dev.git.commit':
          return { ok: true, value: {} }
        default:
          return { ok: false, error: { code: 'unsupported', message: command.operation } }
      }
    },
  } as unknown as DevRuntimeService
  const [selected, setSelected] = createSignal('wt-a')
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(
    render(() => <SourceControlPane runtime={runtime} worktreeId={selected()} />, container)
  )
  const input = () => container.querySelector<HTMLInputElement>('[aria-label="Commit message"]')!
  return {
    calls,
    branches,
    container,
    input,
    sent: (operation: string) => calls.filter((call) => call.operation === operation),
    shown: (branch: string) =>
      until(
        () => !!input()?.placeholder.includes(branch) && !!container.querySelector('[data-sc-row]'),
        `${branch}'s changes`
      ),
    select: setSelected,
    type: async (text: string) => {
      input().value = text
      input().dispatchEvent(new InputEvent('input', { bubbles: true }))
      await promisesSettled()
    },
    enter: () =>
      input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })),
    commitAll: async () => {
      const trigger = container.querySelector<HTMLElement>('[aria-label="More actions"]')!
      trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
      trigger.click()
      await until(() => !!menuItem('Commit'), 'the menu')
      menuItem('Commit')!.click()
      await until(() => !!menuItem('Commit All'), 'the Commit menu')
      menuItem('Commit All')!.click()
      await promisesSettled()
    },
  }
}

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  jest.useRealTimers()
})
afterAll(() => GlobalRegistrator.unregister())

/** The first command of `operation`, held until `release`. */
function held(operation: string) {
  const gate = Promise.withResolvers<Reply>()
  let taken = false
  return {
    release: (value: Reply) => gate.resolve(value),
    answer: (command: Command) => {
      if (command.operation !== operation || taken) return undefined
      taken = true
      return gate.promise
    },
  }
}

test('Commit all commits nothing when the files could not be staged', async () => {
  const pane = world((command) =>
    command.operation === 'dev.git.stage'
      ? { ok: false, error: { code: 'invalid_state', message: 'The Git index is busy.' } }
      : undefined
  )
  await pane.shown('branch-a')
  await pane.type('Everything')
  await pane.commitAll()
  await until(() => pane.sent('dev.git.stage').length === 1, 'the stage')
  await promisesSettled()
  expect(pane.sent('dev.git.commit')).toEqual([])
  expect(pane.input().value).toBe('Everything')
})

test('Commit all never commits in a worktree selected while it staged', async () => {
  const stage = held('dev.git.stage')
  const pane = world(stage.answer)
  await pane.shown('branch-a')
  await pane.type('For A')
  await pane.commitAll()
  await until(() => pane.sent('dev.git.stage').length === 1, 'the stage')
  pane.select('wt-b')
  await pane.shown('branch-b')
  await pane.type('For B')
  stage.release({ ok: true, value: {} })
  await promisesSettled()
  expect(pane.sent('dev.git.commit')).toEqual([])
  expect(pane.input().value).toBe('For B')
})

test('a commit that settles after a switch leaves the other worktree its message', async () => {
  const commitA = held('dev.git.commit')
  const pane = world(commitA.answer)
  await pane.shown('branch-a')
  await pane.type('For A')
  pane.enter()
  await until(() => pane.sent('dev.git.commit').length === 1, "A's commit")
  pane.select('wt-b')
  await pane.shown('branch-b')
  await pane.type('For B')
  commitA.release({ ok: true, value: {} })
  await promisesSettled()
  expect(pane.input().value).toBe('For B')
})

test('a second press never commits twice, also when another worktree finished one meanwhile', async () => {
  const commitA = held('dev.git.commit')
  const commitB = held('dev.git.commit')
  const pane = world((command) =>
    command.body.worktreeId === 'wt-a' ? commitA.answer(command) : commitB.answer(command)
  )
  await pane.shown('branch-a')
  await pane.type('For A')
  pane.enter()
  pane.enter()
  await promisesSettled()
  expect(pane.sent('dev.git.commit')).toHaveLength(1)
  pane.select('wt-b')
  await pane.shown('branch-b')
  await pane.type('For B')
  pane.enter()
  await until(() => pane.sent('dev.git.commit').length === 2, "B's commit")
  commitA.release({ ok: true, value: {} })
  await promisesSettled()
  pane.enter()
  await promisesSettled()
  expect(pane.sent('dev.git.commit')).toHaveLength(2)
  commitB.release({ ok: true, value: {} })
})

test('a message typed while a commit runs is kept', async () => {
  const commit = held('dev.git.commit')
  const pane = world(commit.answer)
  await pane.shown('branch-a')
  await pane.type('First')
  pane.enter()
  await until(() => pane.sent('dev.git.commit').length === 1, 'the commit')
  await pane.type('Second')
  commit.release({ ok: true, value: {} })
  await promisesSettled()
  expect(pane.input().value).toBe('Second')
})

test('a commit names the branch the pane showed, so the host can refuse another', async () => {
  const pane = world()
  await pane.shown('branch-a')
  await pane.type('On branch A')
  pane.enter()
  await until(() => pane.sent('dev.git.commit').length === 1, 'the commit')
  expect(pane.sent('dev.git.commit')[0]!.body).toMatchObject({
    expectedHeadRef: 'branch-a',
    expectedHeadSha: 'a'.repeat(40),
  })
})

test('Confirm push pushes only the branch it was asked for', async () => {
  const pane = world()
  await pane.shown('branch-a')
  const publish = () =>
    [...pane.container.querySelectorAll<HTMLButtonElement>('.dev-sc__publish button')][0]
  await until(() => !!publish(), 'the push button')
  publish()!.click()
  await until(() => publish()!.textContent!.includes('Confirm push'), 'the confirmation')
  // The branch changes in a terminal before the second press.
  pane.branches['wt-a'] = 'branch-c'
  pane.container.querySelector<HTMLElement>('[aria-label="Refresh changes"]')!.click()
  await pane.shown('branch-c')
  publish()!.click()
  await promisesSettled()
  expect(pane.calls.filter((call) => call.operation === 'dev.github.pushPlan')).toEqual([])
  publish()!.click()
  await promisesSettled()
  expect(pane.calls.find((call) => call.operation === 'dev.github.pushPlan')?.body.ref).toBe(
    'branch-c'
  )
})
