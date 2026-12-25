// A deletion that cannot go ahead says why: its button is disabled, so the reason must be read with
// the question, not only stand beside a button the keyboard skips.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { DevConfirmDialog } = await import('../src/sidebar/dev-nav-dialogs')
const { until } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

function description() {
  const id = document.querySelector('[role="alertdialog"]')?.getAttribute('aria-describedby')
  const paragraphs = document.getElementById(id ?? '')?.querySelectorAll('p') ?? []
  return [...paragraphs].map((paragraph) => paragraph.textContent)
}

function open(blockers: readonly string[]) {
  const dispose = render(
    () => (
      <DevConfirmDialog
        title="Delete login?"
        description="Runs the cleanup below."
        blockers={blockers}
        confirmLabel="Delete worktree"
        onConfirm={async () => undefined}
        onClose={() => undefined}
      />
    ),
    document.body
  )
  return dispose
}

test('the dialog is described by each thing that stops it', async () => {
  const closeBlocked = open(['A terminal is running.', 'The branch is checked out elsewhere.'])
  await until(() => description().length > 0, 'a described dialog')
  expect(description()).toEqual([
    'Runs the cleanup below.',
    'A terminal is running.',
    'The branch is checked out elsewhere.',
  ])
  closeBlocked()

  const closeFree = open([])
  await until(() => description().length > 0, 'a described dialog')
  expect(description()).toEqual(['Runs the cleanup below.'])
  closeFree()
})
