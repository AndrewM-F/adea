import { createGroupChannel } from '../../../packages/db/src/conversations'
import { createDatabase, type DatabaseConnection } from '../../../packages/db/src/connection'
import { createTask } from '../../../packages/db/src/tasks'
import { retainOptionalWorkspaceViews } from './helpers/workspace-view-preferences'
import { expect, test } from './support/fixtures'

const databaseUrl =
  process.env.DATABASE_URL ??
  'postgresql://adea_local_app:adea_local_app@127.0.0.1:55432/adea?sslmode=disable'

let connection: DatabaseConnection
test.beforeAll(() => {
  connection = createDatabase(databaseUrl)
})
test.afterAll(() => connection.close())
test.beforeEach(({ page }) => retainOptionalWorkspaceViews(page))

test('a task opens its conversation from the Agents page, a new chat and Virtual', async ({
  page,
}) => {
  test.slow()
  const response = await page.context().request.post('/api/workspaces/bootstrap')
  const account = (await response.json()) as {
    principal: { userId: string }
    workspaces: { id: string }[]
  }
  const workspaceId = account.workspaces[0]!.id
  const owner = { kind: 'user' as const, userId: account.principal.userId }
  const conversation = await createGroupChannel(connection.db, workspaceId, owner, {
    idempotencyKey: crypto.randomUUID(),
    title: 'Ferry research',
  })
  await createTask(
    connection.db,
    workspaceId,
    owner,
    {
      conversation: { channelId: conversation.id },
      objective: 'Find every ferry that runs twice a day.',
      title: 'Compare the ferries',
    },
    { idempotencyKey: crypto.randomUUID(), requestId: crypto.randomUUID() }
  )

  await page.goto('/?app=agent')
  const tasks = page.getByRole('complementary', { name: 'Tasks' })
  const shown = page.getByRole('heading', { name: 'Ferry research', exact: true })
  const openConversation = async () => {
    const row = tasks.locator('[data-task-row]')
    if (await row.isVisible()) await row.click()
    await tasks.getByRole('button', { name: 'Task options' }).click()
    await page.getByRole('menuitem', { name: 'Open conversation' }).click()
    await expect(shown).toBeVisible()
  }
  await expect(page.getByRole('region', { name: 'Agents', exact: true })).toBeVisible({
    timeout: 30_000,
  })
  await expect(tasks.locator('[data-task-row]')).toBeVisible()
  await openConversation()

  await page.getByRole('button', { name: 'New conversation', exact: true }).first().click()
  await expect(shown).toBeHidden()
  // The new conversation takes the keyboard to its composer, which closes a menu opened before that.
  await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toBeFocused()
  await openConversation()

  await page.getByRole('button', { name: 'Virtual view', exact: true }).click()
  await expect(page).toHaveURL(/view=virtual/)
  await expect(tasks).toBeVisible()
  await openConversation()
})
