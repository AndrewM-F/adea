// The Dev view's Git pane over a GitLab remote in nested groups: Push is a plain git push
// (dev.git.pushPlan/pushCommit, bound to the worktree), the remote section reads "Merge request"
// and opens a draft MR, and updating the branch asks GitLab to rebase it. A remote neither forge
// claims keeps Push and hides the section, with no error.
import { expect, type Page } from '@playwright/test'
import { resolve } from 'node:path'
import { test } from './helpers/app-harness-test'

test.use({ headless: true })

const harnessPath = '/__dev-source-control-gitlab'

async function mountPane(page: Page, query = '') {
  await page.setViewportSize({ width: 960, height: 720 })
  await page.route(`**${harnessPath}*`, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: [
        '<!doctype html>',
        '<html><head><meta charset="utf-8"><title>Git pane GitLab harness</title>',
        '<style>html, body { margin: 0; width: 100%; height: 100%; }',
        '#harness-root { display: flex; flex-direction: column; height: 640px; width: 240px; }</style>',
        '</head><body><div id="harness-root"></div></body></html>',
      ].join(''),
    })
  )
  await page.goto(`${harnessPath}${query}`)
  await page.evaluate(
    async (url) => import(url),
    '/@fs' +
      resolve(process.cwd(), 'apps/web/e2e/helpers/dev-source-control-gitlab-harness-app.tsx')
  )
  return page.getByRole('region', { name: 'Source control' })
}

const calls = (page: Page) => page.evaluate(() => window.devSourceControlGitLabHarness.calls())

test('a GitLab remote gets a Merge request section, a draft MR and a server rebase', async ({
  page,
}) => {
  const pane = await mountPane(page)
  await expect(pane.getByRole('button', { name: 'Merge request', exact: true })).toBeVisible()
  await expect(pane.getByRole('button', { name: 'Pull request', exact: true })).toHaveCount(0)
  await expect(pane.getByRole('alert')).toHaveCount(0)

  await pane.getByRole('button', { name: 'Create draft MR' }).click()
  const notices = page.getByRole('region', { name: 'Notifications' })
  await expect(notices.getByText('Draft merge request created.', { exact: true })).toBeVisible()
  await expect(pane.getByText(/!12/)).toBeVisible()
  const created = (await calls(page)).find(
    (call) => call.operation === 'dev.gitlab.createPullRequest'
  )
  expect(created?.body).toMatchObject({
    headRef: 'fix/gitlab-merge-requests',
    baseRef: 'main',
    draft: true,
  })

  await pane.getByRole('button', { name: 'Load checks' }).click()
  await expect(pane.getByText('static')).toBeVisible()

  await pane.getByRole('button', { name: 'Rebase branch' }).click()
  await pane.getByRole('button', { name: 'Confirm rebase' }).click()
  await expect(
    notices.getByText('GitLab rebased the branch. Fetch to update your local copy.', {
      exact: true,
    })
  ).toBeVisible()
  const plan = (await calls(page)).find((call) => call.operation === 'dev.gitlab.syncBranchPlan')
  expect(plan?.body).toMatchObject({ method: 'rebase', expectedHeadSha: 'c'.repeat(40) })
})

test('Push on a GitLab remote is a plain git push bound to the worktree', async ({ page }) => {
  const pane = await mountPane(page)
  await expect(pane.getByRole('button', { name: 'Merge request', exact: true })).toBeVisible()
  // The pane plans a push by itself to see whether the branch is on the remote already.
  const before = (await calls(page)).length
  await pane.getByRole('button', { name: 'Publish Branch', exact: true }).click()
  await pane.getByRole('button', { name: 'Confirm push' }).click()
  await expect(
    page
      .getByRole('region', { name: 'Notifications' })
      .getByText('Pushed fix/gitlab-merge-requests.', { exact: true })
  ).toBeVisible()
  const pushes = (await calls(page))
    .slice(before)
    .filter((call) => call.operation.startsWith('dev.git.push'))
  expect(pushes.slice(0, 2).map((call) => [call.operation, call.resource])).toEqual([
    ['dev.git.pushPlan', 'worktree'],
    ['dev.git.pushCommit', 'worktree'],
  ])
  expect(pushes[0]?.body).toMatchObject({
    ref: 'fix/gitlab-merge-requests',
    expectedLocalSha: 'c'.repeat(40),
  })
  expect((await calls(page)).some((call) => call.operation.startsWith('dev.github.push'))).toBe(
    false
  )
})

test('a remote neither forge claims keeps Push and shows no error', async ({ page }) => {
  const pane = await mountPane(page, '?forge=elsewhere')
  await expect(pane.getByRole('button', { name: 'Publish Branch', exact: true })).toBeVisible()
  await expect(pane.getByRole('button', { name: 'Merge request', exact: true })).toHaveCount(0)
  await expect(pane.getByRole('button', { name: 'Pull request', exact: true })).toHaveCount(0)
  await expect(pane.getByRole('alert')).toHaveCount(0)
})
