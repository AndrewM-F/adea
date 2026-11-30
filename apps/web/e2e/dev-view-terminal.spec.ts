import { expect, test } from './support/fixtures'

async function openFixtureTerminal(page: import('@playwright/test').Page) {
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto('/?view=dev&devE2e=preserved')
  await expect(page.getByRole('region', { name: 'Developer workspace panes' })).toBeVisible({
    timeout: 60_000,
  })
  const terminal = page.getByRole('region', { name: 'terminal pane' }).first()
  await expect(terminal.getByRole('region', { name: /Integrated terminal/ })).toBeVisible({
    timeout: 60_000,
  })
  return terminal.getByRole('region', { name: /Integrated terminal/ })
}

test('terminal attach renders authenticated shell state and remains keyboard accessible', async ({
  page,
}) => {
  const terminal = await openFixtureTerminal(page)
  const pane = page.getByRole('region', { name: 'terminal pane' }).first()

  await expect(terminal.getByText('open', { exact: true })).toBeVisible()
  await expect(terminal.getByText('Authenticated shell integration', { exact: true })).toBeVisible()
  // The working directory shows once the shell has reported it.
  await expect(terminal.getByText('Awaiting authenticated cwd', { exact: true })).toHaveCount(0)
  await expect(terminal.getByRole('listitem', { name: /printf fixture, exit 0/ })).toBeVisible()
  await expect(terminal.getByRole('region', { name: 'Terminal output' })).toBeVisible()
  await expect(terminal).toHaveAttribute('data-attach-from', '0')
  await expect(terminal).toHaveAttribute('data-renderer', /^(webgl|dom)$/)

  await terminal.click()
  await page.keyboard.press('ControlOrMeta+f')
  const search = terminal.getByRole('search', { name: 'Search terminal' })
  await expect(search).toBeVisible()
  await search.getByRole('searchbox', { name: 'Search terminal' }).fill('fixture')
  await expect(search.getByText(/^\d+ match(es)?$/)).toBeVisible()
  await search.getByRole('button', { name: 'Close search' }).click()
  await expect(search).toBeHidden()

  await expect(pane).toHaveAttribute('data-pane-id', 'dev-terminal')
  await expect(terminal.getByRole('textbox', { name: 'Command input' })).toBeVisible()
})

test('terminal reconnects after a bounded transport flap and survives a split', async ({
  page,
}) => {
  const terminal = await openFixtureTerminal(page)

  // The fixture closes its first socket once; observing the replayed sequence
  // proves the client transport reattached instead of fabricating continuity.
  await expect(terminal.getByText('open', { exact: true })).toBeVisible()
  await expect(terminal).toContainText('reconnected', { timeout: 10_000 })

  // A new split must not remount the existing transport or lose its local
  // search state. Counting two visible panes alone cannot prove continuity.
  await terminal.click()
  await page.keyboard.press('ControlOrMeta+f')
  const search = terminal.getByRole('search', { name: 'Search terminal' })
  const query = search.getByRole('searchbox', { name: 'Search terminal' })
  await query.fill('reconnected')
  const originalTerminal = await terminal.elementHandle()
  expect(originalTerminal).not.toBeNull()
  const originalOutput = await terminal.getByLabel('Terminal output').textContent()

  await page.getByRole('button', { name: 'Split right' }).first().click()
  const terminals = page.getByRole('region', { name: /Integrated terminal/ })
  await expect(terminals).toHaveCount(2)
  // The first pane is still the original element, not a rebuilt one.
  const retainedTerminal = terminals.first()
  expect(
    await retainedTerminal.evaluate((element, previous) => element === previous, originalTerminal)
  ).toBe(true)
  await expect(retainedTerminal.getByRole('searchbox', { name: 'Search terminal' })).toHaveValue(
    'reconnected'
  )
  expect(await retainedTerminal.getByLabel('Terminal output').textContent()).toBe(originalOutput)
  await expect(terminals.nth(1).getByText('open', { exact: true })).toBeVisible()
  await expect(terminals.nth(1).getByRole('region', { name: 'Terminal output' })).toBeVisible()
  // `open` is set as soon as the socket exists. The initial fixture bytes prove
  // this pane accepted its own sequence-0 stream instead of dropping output
  // after another pane consumed the shared fixture counter.
  await expect(terminals.nth(1).getByLabel('Terminal output')).toContainText(
    'fixture terminal connected'
  )

  const snapshot = await page
    .getByRole('region', { name: 'Developer workspace panes' })
    .ariaSnapshot()
  expect(snapshot).toContain('terminal pane')
  expect(snapshot).toContain('Command input')
})
