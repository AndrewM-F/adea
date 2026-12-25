import { retainOptionalWorkspaceViews } from './helpers/workspace-view-preferences'
import { expect, test, type Page } from './support/fixtures'

// The Kanban board's real layout: measured in the browser, since a stylesheet read as text cannot
// say what won the cascade.

const LONG_PROJECT = 'A project with quite a long name that keeps going'

test.beforeEach(async ({ page }) => {
  await retainOptionalWorkspaceViews(page)
})

const headers = (version?: number) => ({
  'Idempotency-Key': crypto.randomUUID(),
  'X-Request-Id': crypto.randomUUID(),
  ...(version ? { 'If-Match': String(version) } : {}),
})

async function seedTask(
  page: Page,
  title: string,
  options: { projectName?: string; objective?: string } = {}
) {
  const { request } = page.context()
  const bootstrap = await request.post('/api/workspaces/bootstrap')
  expect(bootstrap.ok()).toBe(true)
  const { workspaces } = (await bootstrap.json()) as { workspaces: { id: string }[] }
  const root = `/api/v1/workspaces/${workspaces[0]!.id}`
  const created = await request.post(`${root}/tasks`, {
    data: { objective: options.objective ?? title, priority: 'normal', title },
    headers: headers(),
  })
  expect(created.ok()).toBe(true)
  if (!options.projectName) return
  const { task } = (await created.json()) as { task: { id: string } }
  const added = await request.post(`${root}/projects`, {
    data: { iconKey: 'folder', name: options.projectName },
    headers: headers(),
  })
  expect(added.ok()).toBe(true)
  const { project } = (await added.json()) as { project: { id: string } }
  const moved = await request.post(`${root}/tasks/${task.id}/project`, {
    data: { projectId: project.id },
    headers: headers(1),
  })
  expect(moved.ok()).toBe(true)
}

async function openBoard(page: Page) {
  await page.goto('/?app=kanban')
  await expect(page.getByRole('region', { name: 'Task board', exact: true })).toBeVisible({
    timeout: 30_000,
  })
}

test('the board keeps the full width of a narrow window', async ({ page }) => {
  test.slow()
  await page.setViewportSize({ width: 900, height: 600 })
  await openBoard(page)
  const surface = await page.locator('.conventional-workspace--board').boundingBox()
  const board = await page.locator('.conventional-kanban').boundingBox()
  expect(surface!.width).toBeGreaterThan(700)
  expect(board!.width).toBe(surface!.width)
})

test('a long project name ends inside its badge on the card', async ({ page }) => {
  test.slow()
  await seedTask(page, 'Named', { projectName: LONG_PROJECT })
  await openBoard(page)
  const card = page.getByRole('region', { name: 'Task board', exact: true }).getByRole('article')
  const name = card.getByText(LONG_PROJECT, { exact: true })
  await expect(name).toBeVisible()
  // A badge that cannot shrink centres its text and cuts it at both ends.
  expect(await card.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0)
  await expect(name).toHaveCSS('text-overflow', 'ellipsis')
})

test('a description with no spaces wraps inside its card', async ({ page }) => {
  test.slow()
  await seedTask(page, 'Path', {
    objective: 'packages/workspace-ui/src/a/very/long/path/'.repeat(4),
  })
  await openBoard(page)
  const text = page.locator('.conventional-kanban-card__objective')
  await expect(text).toBeVisible()
  expect(await text.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0)
})

test('long names and titles stay inside the task panel', async ({ page }) => {
  test.slow()
  await seedTask(page, 'x'.repeat(180))
  await seedTask(page, 'Named', { projectName: LONG_PROJECT })
  await openBoard(page)
  await page.getByRole('button', { name: 'Named', exact: true }).click()
  const panel = page.getByRole('dialog', { name: 'Edit task' })
  await expect(panel).toBeVisible()
  const project = panel.getByRole('combobox', { name: 'Project' })
  const agent = panel.getByRole('combobox', { name: 'Agent' })
  await expect(project).toBeVisible()
  // The panel slides in: boxes read during the slide belong to different moments.
  await panel.evaluate((element) =>
    Promise.allSettled(
      element
        .getAnimations({ subtree: true })
        .flatMap((animation) =>
          animation.effect?.getComputedTiming().iterations === Infinity ? [] : animation.finished
        )
    )
  )
  const [projectBox, agentBox, panelBox, title] = await Promise.all([
    project.boundingBox(),
    agent.boundingBox(),
    panel.boundingBox(),
    panel.getByRole('textbox', { name: 'Title' }).boundingBox(),
  ])
  expect(projectBox!.x + projectBox!.width).toBeLessThan(agentBox!.x)
  expect(agentBox!.x + agentBox!.width).toBeLessThan(panelBox!.x + panelBox!.width)
  expect(title!.x + title!.width).toBeLessThan(panelBox!.x + panelBox!.width)
})
