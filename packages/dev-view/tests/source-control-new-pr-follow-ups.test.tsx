// Creating a pull request with "Merge when ready" reads the new head first.
// When that read failed, the step was dropped without a word: the dialog
// opened the pull request and reported nothing. The DOM is registered before
// the components load because Solid's browser build decides what it is when
// it is imported.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { NewPullRequestDialog } = await import('../src/source-control-app/components/dialogs')
const { promisesSettled, until } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

const byLabel = (text: string) =>
  [
    ...document.querySelectorAll<HTMLInputElement>('input[role="switch"], input[type="checkbox"]'),
  ].find((input) => input.closest('[data-slot], div, label')?.textContent?.includes(text))
const createButton = () =>
  [...document.querySelectorAll('button')].find((button) =>
    button.textContent?.includes('Create pull request')
  )

test('a failed head read is reported as the merge-when-ready step', async () => {
  const notices: Array<[string, string | undefined]> = []
  const created: string[] = []
  const client = {
    branches: async () => [{ name: 'main' }, { name: 'dana/widgets' }],
    compare: async () => ({
      aheadBy: 1,
      behindBy: 0,
      commitCount: 1,
      changedFiles: 1,
      additions: 1,
      deletions: 0,
    }),
    createPullRequest: async () => ({ id: 'gh:acme/widgets#7', reconciled: false }),
    update: async () => ({}),
    summary: async () => {
      throw new Error('summary unavailable')
    },
    autoMerge: async () => ({}),
  }
  const dispose = render(
    () => (
      <NewPullRequestDialog
        open
        repoId="repo-1"
        repoLabel="acme / widgets"
        providerName="GitHub"
        client={client as never}
        onClose={() => {}}
        onCreated={(id) => created.push(id)}
        notify={(message, tone) => notices.push([message, tone])}
      />
    ),
    document.body
  )
  await until(
    () => byLabel('Merge when ready') !== undefined && createButton()?.disabled === false,
    'the dialog ready to create'
  )
  // The dialog opens as a draft, which holds Merge when ready off.
  expect(byLabel('Open as draft')!.checked).toBe(true)
  byLabel('Open as draft')!.click()
  await until(() => !byLabel('Merge when ready')!.disabled, 'Merge when ready offered')
  byLabel('Merge when ready')!.click()
  await until(() => byLabel('Merge when ready')!.checked, 'Merge when ready switched on')
  createButton()!.click()
  await until(() => notices.length > 0, 'the follow-up notice')
  // A second notice would come from the same chain of promises.
  await promisesSettled()

  expect(created).toEqual(['gh:acme/widgets#7'])
  expect(notices).toHaveLength(1)
  expect(notices[0]![0]).toContain('merge when ready (summary unavailable)')
  expect(notices[0]![1]).toBe('error')
  dispose()
})

test('merge when ready uses a method the repository allows', async () => {
  // Regression: the method last chosen anywhere was sent as it was, so after "Rebase and merge" in
  // one repository a new pull request in a squash-only one reported a setting that did not apply.
  const asked: unknown[] = []
  const notices: string[] = []
  const client = {
    branches: async () => [{ name: 'main' }, { name: 'dana/widgets' }],
    compare: async () => ({
      aheadBy: 1,
      behindBy: 0,
      commitCount: 1,
      changedFiles: 1,
      additions: 1,
      deletions: 0,
    }),
    createPullRequest: async () => ({ id: 'gh:acme/widgets#7', reconciled: false }),
    update: async () => ({}),
    summary: async () => ({ headSha: 'sha-1', mergeMethods: ['squash'] }),
    autoMerge: async (...args: unknown[]) => {
      asked.push(args)
    },
  }
  const dispose = render(
    () => (
      <NewPullRequestDialog
        open
        repoId="repo-1"
        repoLabel="acme / widgets"
        providerName="GitHub"
        mergeMethod="rebase"
        mergeMethods={['squash']}
        client={client as never}
        onClose={() => {}}
        onCreated={() => {}}
        notify={(message) => notices.push(message)}
      />
    ),
    document.body
  )
  await until(() => createButton()?.disabled === false, 'the dialog ready to create')
  byLabel('Open as draft')!.click()
  await until(() => !byLabel('Merge when ready')!.disabled, 'Merge when ready offered')
  expect(document.body.textContent).toContain('Squash and merge once approvals and checks are in.')
  byLabel('Merge when ready')!.click()
  await until(() => byLabel('Merge when ready')!.checked, 'Merge when ready switched on')
  createButton()!.click()
  await until(() => notices.length > 0, 'the notice')
  expect(asked).toEqual([['gh:acme/widgets#7', 'sha-1', true, 'squash']])
  expect(notices).toEqual(['Pull request created.'])
  dispose()
})

const field = () => document.querySelector<HTMLTextAreaElement>('#dev-scm-new-body')!

test('a description survives closing the dialog, and Cancel or creating drops it', async () => {
  // Regression: Escape, or a press beside the dialog, threw a written description away.
  let closed = 0
  const client = {
    branches: async () => [{ name: 'main' }, { name: 'dana/widgets' }],
    compare: async () => ({
      aheadBy: 1,
      behindBy: 0,
      commitCount: 1,
      changedFiles: 1,
      additions: 1,
      deletions: 0,
    }),
    createPullRequest: async () => ({ id: 'gh:acme/widgets#7', reconciled: false }),
  }
  const open = async (repoId = 'repo-kept') => {
    const dispose = render(
      () => (
        <NewPullRequestDialog
          open
          repoId={repoId}
          repoLabel="acme / widgets"
          providerName="GitHub"
          client={client as never}
          onClose={() => (closed += 1)}
          onCreated={() => (closed += 1)}
          notify={() => {}}
        />
      ),
      document.body
    )
    await until(() => createButton()?.disabled === false, 'the dialog ready to create')
    return dispose
  }
  const write = (text: string) => {
    field().value = text
    field().dispatchEvent(new Event('input', { bubbles: true }))
  }

  let dispose = await open()
  write('Why this change')
  dispose()
  // Another repository starts empty.
  dispose = await open('repo-other')
  expect(field().value).toBe('')
  dispose()
  dispose = await open()
  expect(field().value).toBe('Why this change')
  ;[...document.querySelectorAll('button')]
    .find((button) => button.textContent?.trim() === 'Cancel')!
    .click()
  await until(() => closed === 1, 'the dialog asked to close')
  dispose()
  dispose = await open()
  expect(field().value).toBe('')
  write('Second try')
  createButton()!.click()
  await until(() => closed === 2, 'the pull request created')
  dispose()
  dispose = await open()
  expect(field().value).toBe('')
  dispose()
})
