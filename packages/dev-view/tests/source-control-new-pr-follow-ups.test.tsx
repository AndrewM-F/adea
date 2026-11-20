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

afterAll(() => GlobalRegistrator.unregister())

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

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
  for (let index = 0; index < 5; index += 1) await flush()

  const switches = [
    ...document.querySelectorAll<HTMLInputElement>('input[role="switch"], input[type="checkbox"]'),
  ]
  const byLabel = (text: string) =>
    switches.find((input) => input.closest('[data-slot], div, label')?.textContent?.includes(text))
  byLabel('Open as draft')!.click()
  await flush()
  byLabel('Merge when ready')!.click()
  await flush()
  const createButton = [...document.querySelectorAll('button')].find((button) =>
    button.textContent?.includes('Create pull request')
  )!
  createButton.click()
  for (let index = 0; index < 5; index += 1) await flush()

  expect(created).toEqual(['gh:acme/widgets#7'])
  expect(notices).toHaveLength(1)
  expect(notices[0]![0]).toContain('merge when ready (summary unavailable)')
  expect(notices[0]![1]).toBe('error')
  dispose()
})
