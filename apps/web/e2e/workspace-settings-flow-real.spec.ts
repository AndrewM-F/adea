// Real-backend flow for the workspace settings the member edits by hand: no request is mocked.
// A temporary session owns a Home workspace and a created one; the flow opens Settings from the
// URL hash and changes the workspace's icon, accent and archived list the way a person does.
import { expect, test, type BrowserContext, type Page } from '@playwright/test'

async function createWorkspace(context: BrowserContext, name: string): Promise<string> {
  const bootstrap = await context.request.post('/api/workspaces/bootstrap')
  expect(bootstrap.ok()).toBe(true)
  const created = await context.request.post('/api/workspaces', {
    data: { name, scene: 'work' },
    headers: { 'Idempotency-Key': crypto.randomUUID() },
  })
  expect(created.ok(), `create workspace: ${created.status()}`).toBe(true)
  const body = (await created.json()) as { workspace?: { id: string }; id?: string }
  return (body.workspace?.id ?? body.id)!
}

async function openWorkspaceGeneral(page: Page, workspaceId: string) {
  await page.goto(`/?workspace=${encodeURIComponent(workspaceId)}#settings/workspace-general`, {
    timeout: 120_000,
  })
  const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
  await expect(dialog).toBeVisible({ timeout: 120_000 })
  return dialog
}

test('picking a workspace icon saves it and the mark follows', async ({ page }) => {
  const id = await createWorkspace(page.context(), 'Icon flow')
  const dialog = await openWorkspaceGeneral(page, id)
  const status = dialog.getByRole('status', { name: 'Workspace identity save status' })
  await dialog.getByRole('button', { name: /^Workspace icon:/ }).click()
  await page.getByTitle('Rocket', { exact: true }).click()
  await expect(status).toHaveText('Saved.')
  await expect(dialog.getByRole('button', { name: 'Workspace icon: Rocket' })).toBeVisible()
})

test('the Appearance tab hands over to the right-pane panel, and Manage themes stays a small dialog', async ({
  page,
}) => {
  const id = await createWorkspace(page.context(), 'Appearance flow')
  const dialog = await openWorkspaceGeneral(page, id)
  await dialog.getByRole('tab', { name: 'Appearance', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Settings', exact: true })).toBeHidden()
  const panel = page.getByRole('dialog', { name: 'Appearance', exact: true })
  await expect(panel).toBeVisible()
  await panel.getByRole('button', { name: 'Manage themes', exact: true }).click()
  const library = page.getByRole('dialog', { name: 'Manage themes', exact: true })
  await expect(library).toBeVisible()
  const box = (await library.boundingBox())!
  expect(box.width).toBeLessThanOrEqual(480)
  await page.screenshot({ path: 'test-results/manage-themes.png' })
})

test('a workspace with nothing archived says so instead of reporting a failure', async ({
  page,
}) => {
  const id = await createWorkspace(page.context(), 'Archive flow')
  const dialog = await openWorkspaceGeneral(page, id)
  await expect(dialog.getByText('No archived workspaces.', { exact: true })).toBeVisible()
  await expect(dialog.getByText('Archived workspaces could not be loaded.')).toHaveCount(0)
})

test('a custom accent is one button that opens the color field, with no hex box', async ({
  page,
}) => {
  const id = await createWorkspace(page.context(), 'Accent flow')
  const dialog = await openWorkspaceGeneral(page, id)
  const status = dialog.getByRole('status', { name: 'Workspace identity save status' })
  await expect(dialog.getByRole('button', { name: 'Custom', exact: true })).toBeVisible()
  await expect(dialog.getByRole('textbox', { name: 'Custom accent hex' })).toHaveCount(0)
  await dialog.locator('input[type="color"]').fill('#2563eb')
  await expect(status).toHaveText('Saved.')
  await expect(dialog.getByRole('button', { name: 'Custom', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true'
  )
})
