// Creating a pull request with "Merge when ready" reads the new head first.
// When that read failed, the step was dropped without a word: the dialog
// opened the pull request and reported nothing. The DOM is registered before
// the components load because Solid's browser build decides what it is when
// it is imported.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, Show } = await import('solid-js')
const { NewPullRequestDialog } = await import('../src/source-control-app/components/dialogs')
const { promisesSettled, until } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

const createButton = () =>
  [...document.querySelectorAll('button')].find((button) =>
    button.textContent?.includes('Create pull request')
  )

// The dialog unmounts when it closes, so what the creation reports after that was lost: a pull
// request nobody was told about.
test('the dialog stays open while the pull request is being created', async () => {
  const [open, setOpen] = createSignal<{ repoId: string } | undefined>({ repoId: 'repo-1' })
  const creating = Promise.withResolvers<object>()
  let asked = 0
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
    createPullRequest: () => {
      asked += 1
      return creating.promise
    },
  }
  const dispose = render(
    () => (
      <Show when={open()}>
        {(target) => (
          <NewPullRequestDialog
            open
            repoId={target().repoId}
            repoLabel="acme / widgets"
            providerName="GitHub"
            client={client as never}
            onClose={() => setOpen(undefined)}
            onCreated={() => setOpen(undefined)}
            notify={(message) => notices.push(message)}
          />
        )}
      </Show>
    ),
    document.body
  )
  await until(() => createButton()?.disabled === false, 'the dialog ready to create')
  createButton()!.click()
  await until(() => asked === 1, 'the creation')
  const cancel = [...document.querySelectorAll('button')].find(
    (button) => button.textContent?.trim() === 'Cancel'
  )!
  cancel.click()
  await promisesSettled()
  expect(open()).toBeDefined()
  creating.resolve({ id: 'gh:acme/widgets#7', reconciled: false })
  await until(() => open() === undefined, 'the dialog to close')
  expect(notices).toEqual(['Pull request created.'])
  dispose()
})
