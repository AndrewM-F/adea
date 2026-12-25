// Leaving a Settings page while it archives, reopens, exports or restores still says how it ended.
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { type AgentHqApiClient, ApiClientError } from '@adea-ai/api-client'
import type { JSX } from '@solidjs/web'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { AgentHqQueryProvider } = await import('@adea-ai/data/provider')
const { WorkspaceArchiveSettings } = await import('../../src/workspace-archive-settings')
const { WorkspaceArchivedSettings } = await import('../../src/workspace-archived-settings')
const { WorkspaceExportSettings, WorkspaceRestoreSettings } =
  await import('../../src/workspace-portable-settings')
const { CreateWorkspaceDialog, RenameConversationDialog } =
  await import('../../src/create-workspace-dialogs')
const { WorkspaceArchivedProjectsSettings } =
  await import('../../src/workspace-archived-projects-settings')
const { promisesSettled, until } = await import('./until')

let dispose = () => {}
// Another file in the same run may have left its own.
beforeEach(clearRecordedToasts)
afterEach(() => {
  dispose()
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const workspace = { id: 'one', name: 'Studio' }

/** The page over a client whose slow call the test ends after the page is gone. */
function mount(slow: string, page: (client: AgentHqApiClient) => JSX.Element) {
  const call = Promise.withResolvers<unknown>()
  let asked = false
  const client = {
    listWorkspaceMembers: async () => ({ members: [] }),
    listArchivedWorkspaces: async () => ({ workspaces: [workspace] }),
    listArchivedProjects: async () => [{ ...workspace, version: 1 }],
    [slow]: () => {
      asked = true
      return call.promise
    },
  } as unknown as AgentHqApiClient
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <AgentHqQueryProvider>{page(client)}</AgentHqQueryProvider>, host)
  flush()
  return {
    async leave() {
      await until(() => asked, slow)
      dispose()
      dispose = () => {}
    },
    refuse: () => call.reject(new ApiClientError('Unavailable', 503)),
    answer: call.resolve,
  }
}

async function press(name: string) {
  const find = () =>
    [...document.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.getAttribute('aria-label') === name || button.textContent?.trim() === name
    )
  await until(() => find() !== undefined, name)
  find()!.click()
  flush()
}

const says = async (title: string) => {
  await until(() => recordedTitles().length > 0, title)
  expect(recordedTitles()).toEqual([title])
}

test('an archive that fails', async () => {
  const page = mount('archiveWorkspace', (client) => (
    <WorkspaceArchiveSettings client={client} workspace={workspace} />
  ))
  await press('Archive workspace')
  await press('Archive workspace')
  await page.leave()
  page.refuse()
  await says('Workspace could not be archived. Try again.')
})

test('a reopen that fails', async () => {
  const page = mount('reopenWorkspace', (client) => <WorkspaceArchivedSettings client={client} />)
  await press('Reopen Studio')
  await page.leave()
  page.refuse()
  await says('Workspace could not be reopened. Try again.')
})

test('a project restore that fails', async () => {
  const page = mount('restoreProject', (client) => (
    <WorkspaceArchivedProjectsSettings client={client} workspace={workspace} />
  ))
  await press('Restore Studio')
  await press('Restore project')
  await page.leave()
  page.refuse()
  await says('The project could not be restored. Try again.')
})

test('an export that fails', async () => {
  const page = mount('exportWorkspace', (client) => (
    <WorkspaceExportSettings client={client} workspace={workspace} />
  ))
  await press('Export…')
  await press('Download export')
  await page.leave()
  page.refuse()
  await says('The export could not be prepared. Try again.')
})

const restoring = async () => {
  const page = mount('importWorkspace', (client) => <WorkspaceRestoreSettings client={client} />)
  const picker = document.querySelector<HTMLInputElement>('input[type="file"]')!
  const text = JSON.stringify({
    format: 'adea.portable-workspace-export',
    formatVersion: 2,
    content: { workspace: { name: 'Studio' } },
  })
  Object.defineProperty(picker, 'files', { value: [new File([text], 'studio.json')] })
  picker.dispatchEvent(new Event('change', { bubbles: true }))
  await press('Restore workspace')
  await page.leave()
  return page
}

test('a workspace restore that fails', async () => {
  const page = await restoring()
  page.refuse()
  await says('The workspace could not be restored. Try again.')
})

test('a workspace restore that finishes', async () => {
  const page = await restoring()
  page.answer({ workspaceId: 'new', counts: {} })
  await says('Studio is restored.')
})

for (const [title, message, dialog] of [
  [
    'a new workspace that fails after its dialog closed',
    'Workspace could not be created. Try again.',
    (work: () => Promise<void>, close: () => void) => (
      <CreateWorkspaceDialog open busy={false} onClose={close} onCreate={work} />
    ),
  ],
  [
    'a conversation rename that fails after its dialog closed',
    'Conversation could not be renamed.',
    (work: () => Promise<void>, close: () => void) => (
      <RenameConversationDialog
        open
        busy={false}
        initialTitle="Plan"
        onClose={close}
        onSave={work}
      />
    ),
  ],
] as const) {
  const send = () => {
    const field = document.querySelector<HTMLInputElement>('form input')!
    field.value = 'Studio'
    field.dispatchEvent(new Event('input', { bubbles: true }))
    flush()
    field.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  }
  test(title, async () => {
    const work = Promise.withResolvers<void>()
    const host = document.body.appendChild(document.createElement('div'))
    const leave = render(
      () =>
        dialog(
          () => work.promise,
          () => {}
        ),
      host
    )
    flush()
    send()
    leave()
    work.reject(new Error('offline'))
    await says(message)
  })
  test(`${title.split(' that')[0]} that finishes late leaves a reopened dialog open`, async () => {
    const work = Promise.withResolvers<void>()
    let closes = 0
    const host = document.body.appendChild(document.createElement('div'))
    const leave = render(
      () =>
        dialog(
          () => work.promise,
          () => (closes += 1)
        ),
      host
    )
    flush()
    send()
    leave()
    work.resolve()
    await promisesSettled()
    expect(closes).toBe(0)
  })
}
