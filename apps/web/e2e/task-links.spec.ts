import type { BrowserContext } from '@playwright/test'
import { eq, inArray } from 'drizzle-orm'

import { createDatabase, type DatabaseConnection } from '../../../packages/db/src/connection'
import { createGroupChannel } from '../../../packages/db/src/conversations'
import { createTask, setTaskConversationReferences } from '../../../packages/db/src/tasks'
import {
  agents,
  authorizationAuditRecords,
  channelParticipants,
  channelReadStates,
  channels,
  tasks,
  temporaryUserSessions,
  users,
  workspaceEvents,
  workspaceMemberships,
  workspaces,
} from '../../../packages/db/src/schema'
import { retainOptionalWorkspaceViews } from './helpers/workspace-view-preferences'
import { expect, test, type Page } from './support/fixtures'

// Opening a task from a link and leaving it again, in a new account: no conversations yet.

const databaseUrl =
  process.env.DATABASE_URL ??
  'postgresql://adea_local_app:adea_local_app@127.0.0.1:55432/adea?sslmode=disable'

const editTask = (page: Page) => page.getByRole('dialog', { name: 'Edit task' })

test.describe('task links and the task panel', () => {
  let connection: DatabaseConnection
  const workspaceIds: string[] = []
  const userIds: string[] = []

  test.beforeAll(() => {
    connection = createDatabase(databaseUrl)
  })

  test.afterAll(async () => {
    const db = connection.db
    if (workspaceIds.length) {
      for (const table of [
        authorizationAuditRecords,
        channelReadStates,
        channelParticipants,
        tasks,
        channels,
        agents,
        workspaceEvents,
        workspaceMemberships,
      ])
        await db.delete(table).where(inArray(table.workspaceId, workspaceIds))
      await db.delete(workspaces).where(inArray(workspaces.id, workspaceIds))
    }
    for (const userId of userIds) {
      await db.delete(temporaryUserSessions).where(eq(temporaryUserSessions.userId, userId))
      await db.delete(users).where(eq(users.id, userId))
    }
    await connection.close()
  })

  async function seedTask(page: Page, context: BrowserContext, title: string) {
    await retainOptionalWorkspaceViews(page)
    const response = await context.request.post('/api/workspaces/bootstrap')
    expect(response.status()).toBe(200)
    const account = (await response.json()) as {
      principal: { userId: string }
      workspaces: { id: string }[]
    }
    workspaceIds.push(...account.workspaces.map(({ id }) => id))
    userIds.push(account.principal.userId)
    return createTask(
      connection.db,
      account.workspaces[0]!.id,
      { kind: 'user', userId: account.principal.userId },
      { objective: `Objective for ${title}`, title },
      { idempotencyKey: crypto.randomUUID(), requestId: crypto.randomUUID() }
    )
  }

  test('a link opens its task in a workspace without conversations', async ({ page, context }) => {
    test.slow()
    const task = await seedTask(page, context, 'Linked task')
    await page.goto(`/?view=agent&app=kanban&task=${task.id}`)
    await expect(editTask(page)).toBeVisible({ timeout: 40_000 })
    await expect(page).not.toHaveURL(/task=/)
  })

  test('a link opens a task older than the 200 the board lists', async ({ page, context }) => {
    test.slow()
    const old = await seedTask(page, context, 'Oldest task')
    await connection.db.insert(tasks).values(
      Array.from({ length: 200 }, (_, index) => ({
        creatorUserId: userIds.at(-1)!,
        createdAt: new Date(Date.now() + 1_000 + index),
        objective: `Objective ${index}`,
        title: `Newer task ${index}`,
        workspaceId: old.workspaceId,
      }))
    )
    await page.goto(`/?view=agent&app=kanban&task=${old.id}`)
    await expect(editTask(page)).toBeVisible({ timeout: 40_000 })
    await expect(editTask(page).getByRole('textbox', { name: 'Title' })).toHaveValue('Oldest task')
    await expect(page).not.toHaveURL(/task=/)
  })

  // A signed-out desktop answers an archived task by id, where the cloud answers 404.
  test('a link to an archived task says so and leaves the address', async ({ page, context }) => {
    test.slow()
    const listed = await seedTask(page, context, 'Listed task')
    const archived = { ...listed, id: crypto.randomUUID(), lifecycleState: 'archived' }
    await page.route(`**/api/v1/workspaces/*/tasks/${archived.id}`, (route) =>
      route.fulfill({ json: { task: archived } })
    )
    await page.goto(`/?view=agent&app=kanban&task=${archived.id}`)
    await expect(page.getByText('This task is no longer available').first()).toBeVisible({
      timeout: 40_000,
    })
    await expect(page).not.toHaveURL(/task=/)
    await expect(editTask(page)).toHaveCount(0)
  })

  test('a link to a task that is gone says so and leaves the address', async ({
    page,
    context,
    consoleGuard,
  }) => {
    test.slow()
    consoleGuard.expect({
      why: 'the link names a task that does not exist',
      status: 404,
      url: /\/tasks\/[0-9a-f-]+$/,
    })
    await seedTask(page, context, 'Remaining task')
    await page.goto(`/?view=agent&app=kanban&task=${crypto.randomUUID()}`)
    await expect(page.getByText('This task is no longer available').first()).toBeVisible({
      timeout: 40_000,
    })
    await expect(page).not.toHaveURL(/task=/)
    await expect(page.getByRole('button', { name: 'Remaining task', exact: true })).toBeVisible()
  })

  test('the task panel closes when Back leaves Kanban', async ({ page, context }) => {
    test.slow()
    await seedTask(page, context, 'Panel task')
    await page.goto('/?view=agent')
    const rail = page.getByRole('navigation', { name: 'ADEA navigation' })
    await rail.getByRole('button', { name: 'Kanban', exact: true }).click({ timeout: 40_000 })
    await page.getByRole('button', { name: 'Panel task', exact: true }).click()
    await expect(editTask(page)).toBeVisible()

    await page.goBack()
    await expect(page).not.toHaveURL(/app=kanban/)
    await expect(page.locator('[role="dialog"]')).toHaveCount(0)
    // The page behind the panel is back for assistive technology too.
    await expect(rail.getByRole('button', { name: 'Kanban', exact: true })).toBeVisible()

    await page.goForward()
    await expect(page.getByRole('button', { name: 'Panel task', exact: true })).toBeVisible()
    await expect(editTask(page)).toHaveCount(0)
  })

  test('a started task says whose computer it waits for, on the board and in the Tasks sidebar', async ({
    page,
    context,
  }) => {
    test.slow()
    const task = await seedTask(page, context, 'Started task')
    await page.goto('/?view=agent')
    const rail = page.getByRole('navigation', { name: 'ADEA navigation' })
    await rail.getByRole('button', { name: 'Kanban', exact: true }).click({ timeout: 40_000 })
    const card = page.getByRole('article').filter({ hasText: task.title })
    const queued = page.waitForResponse(
      (response) => response.request().method() !== 'GET' && response.url().includes(task.id)
    )
    await card.getByRole('button', { name: /^Start(?!ed)/ }).click()
    expect((await queued).ok()).toBe(true)
    await expect(card.getByText('Waiting for ADEA to be open on your computer.')).toBeVisible()

    // The same person as a plain member: Octy never runs for them.
    await connection.db
      .update(workspaceMemberships)
      .set({ role: 'member' })
      .where(eq(workspaceMemberships.workspaceId, task.workspaceId))
    await page.reload()
    const reason = 'Waiting for an owner’s or admin’s computer.'
    await expect(card.getByText(reason)).toBeVisible({ timeout: 40_000 })
    await rail.getByRole('button', { name: 'Agent view', exact: true }).click()
    const sidebar = page.getByRole('complementary', { name: 'Tasks' })
    if (!(await sidebar.isVisible())) await page.keyboard.press('ControlOrMeta+Shift+X')
    await expect(sidebar.getByText(reason)).toBeVisible()
  })

  test('a task without a conversation says so', async ({ page, context }) => {
    test.slow()
    const task = await seedTask(page, context, 'Quiet task')
    await page.goto('/?view=agent')
    await page
      .getByRole('navigation', { name: 'ADEA navigation' })
      .getByRole('button', { name: 'Kanban', exact: true })
      .click({ timeout: 40_000 })
    await page.getByRole('button', { name: task.title, exact: true }).click()
    await editTask(page).getByRole('button', { name: 'Open conversation' }).click()
    await expect(page.getByText('This task has no conversation yet').first()).toBeVisible()
  })

  test('Open conversation shows the task’s own, not an empty new one', async ({
    page,
    context,
  }) => {
    test.slow()
    const task = await seedTask(page, context, 'Discussed task')
    const owner = { kind: 'user', userId: userIds.at(-1)! } as const
    const channel = await createGroupChannel(connection.db, task.workspaceId, owner, {
      idempotencyKey: crypto.randomUUID(),
      title: 'Launch talk',
    })
    await setTaskConversationReferences(
      connection.db,
      task.workspaceId,
      task.id,
      owner,
      { channelId: channel.id },
      {
        expectedVersion: task.version,
        idempotencyKey: crypto.randomUUID(),
        requestId: crypto.randomUUID(),
      }
    )
    await page.goto('/?view=agent')
    await page.getByRole('button', { name: 'New conversation' }).first().click({ timeout: 40_000 })
    await expect(page.getByRole('textbox', { name: 'Message' }).first()).toBeVisible()
    await page
      .getByRole('navigation', { name: 'ADEA navigation' })
      .getByRole('button', { name: 'Kanban', exact: true })
      .click()
    await page.getByRole('button', { name: task.title, exact: true }).click()
    await editTask(page).getByRole('button', { name: 'Open conversation' }).click()
    await expect(page).not.toHaveURL(/app=kanban/)
    await expect(editTask(page)).toHaveCount(0)
    await expect(page.getByRole('heading', { name: 'Launch talk' })).toBeVisible()
  })
})
