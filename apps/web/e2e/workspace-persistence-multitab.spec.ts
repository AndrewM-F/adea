import { expect, test, type Page } from '@playwright/test'

type OwnerSnapshot = Readonly<{
  candidates: readonly string[]
  conflicts: readonly string[]
  draft: string
  ownerId: string
}>

declare global {
  interface Window {
    workspacePersistenceBrowser?: Readonly<{
      snapshot(ownerId: string): OwnerSnapshot
    }>
  }
}

const OWNER_A = 'principal-a'
const OWNER_B = 'principal-b'
const DRAFT_ONE = 'draft from first tab'
const DRAFT_TWO = 'draft from second tab'
const DRAFT_B = 'private draft for owner B'

async function openOwner(page: Page, ownerId: string) {
  await page.goto(`/test/workspace-persistence-browser.html?owner=${encodeURIComponent(ownerId)}`)
  await expect(page.getByTestId('persistence-ready')).toHaveText('ready')
}

async function readOwner(page: Page, ownerId: string): Promise<OwnerSnapshot> {
  return page.evaluate((id) => {
    if (!window.workspacePersistenceBrowser) throw new Error('Persistence probe is unavailable')
    return window.workspacePersistenceBrowser.snapshot(id)
  }, ownerId)
}

test('same-owner tabs preserve divergent drafts across reload without exposing another owner', async ({
  context,
  page,
}) => {
  const secondTab = await context.newPage()
  await Promise.all([openOwner(page, OWNER_A), openOwner(secondTab, OWNER_A)])

  await page.getByRole('textbox', { name: 'Shared channel draft' }).fill(DRAFT_ONE)
  await expect.poll(async () => (await readOwner(page, OWNER_A)).draft).toBe(DRAFT_ONE)

  await secondTab.getByRole('textbox', { name: 'Shared channel draft' }).fill(DRAFT_TWO)
  await expect
    .poll(async () => (await readOwner(secondTab, OWNER_A)).conflicts.toSorted())
    .toEqual([DRAFT_ONE, DRAFT_TWO].toSorted())
  await expect(secondTab.getByTestId('draft-conflicts').locator('li')).toHaveText(
    [DRAFT_ONE, DRAFT_TWO].toSorted()
  )

  const ownerBTab = await context.newPage()
  await openOwner(ownerBTab, OWNER_B)
  const ownerBDraft = ownerBTab.getByRole('textbox', { name: 'Shared channel draft' })
  await expect(ownerBDraft).toHaveValue('')
  await expect(ownerBTab.getByTestId('draft-conflicts').locator('li')).toHaveCount(0)
  await ownerBDraft.fill(DRAFT_B)
  await expect.poll(async () => (await readOwner(ownerBTab, OWNER_B)).draft).toBe(DRAFT_B)

  await ownerBTab.reload()
  await expect(ownerBTab.getByTestId('persistence-ready')).toHaveText('ready')
  await expect(ownerBTab.getByRole('textbox', { name: 'Shared channel draft' })).toHaveValue(
    DRAFT_B
  )
  await expect(ownerBTab.getByTestId('draft-conflicts')).not.toContainText(DRAFT_ONE)
  await expect(ownerBTab.getByTestId('draft-conflicts')).not.toContainText(DRAFT_TWO)

  await page.reload()
  await expect(page.getByTestId('persistence-ready')).toHaveText('ready')
  await expect(page.getByRole('textbox', { name: 'Shared channel draft' })).toHaveValue(DRAFT_TWO)
  // A reloaded tab is a new window that has edited nothing, so it lists no conflict of its own;
  // both divergent drafts stay preserved in storage for the owner.
  await expect(page.getByTestId('draft-conflicts').locator('li')).toHaveCount(0)

  const snapshotA = await readOwner(page, OWNER_A)
  const snapshotB = await readOwner(ownerBTab, OWNER_B)
  expect(snapshotA.candidates.toSorted()).toEqual([DRAFT_ONE, DRAFT_TWO].toSorted())
  expect(snapshotA.conflicts.toSorted()).toEqual([DRAFT_ONE, DRAFT_TWO].toSorted())
  expect(JSON.stringify(snapshotA)).not.toContain(DRAFT_B)
  expect(JSON.stringify(snapshotB)).not.toContain(DRAFT_ONE)
  expect(JSON.stringify(snapshotB)).not.toContain(DRAFT_TWO)
})

test('an already-open same-owner tab receives conflict status when another tab writes', async ({
  context,
  page,
}) => {
  const secondTab = await context.newPage()
  await Promise.all([openOwner(page, OWNER_A), openOwner(secondTab, OWNER_A)])

  await page.getByRole('textbox', { name: 'Shared channel draft' }).fill(DRAFT_ONE)
  await expect.poll(async () => (await readOwner(page, OWNER_A)).draft).toBe(DRAFT_ONE)
  await secondTab.getByRole('textbox', { name: 'Shared channel draft' }).fill(DRAFT_TWO)
  await expect
    .poll(async () => (await readOwner(secondTab, OWNER_A)).conflicts.toSorted())
    .toEqual([DRAFT_ONE, DRAFT_TWO].toSorted())

  await expect(page.getByTestId('draft-conflicts').locator('li')).toHaveText(
    [DRAFT_ONE, DRAFT_TWO].toSorted()
  )
  await expect(page.getByRole('textbox', { name: 'Shared channel draft' })).toHaveValue(DRAFT_ONE)
})

test('an owner transition ignores later storage events from the retired owner', async ({
  context,
  page,
}) => {
  const secondTab = await context.newPage()
  await Promise.all([openOwner(page, OWNER_A), openOwner(secondTab, OWNER_A)])

  await page.getByRole('textbox', { name: 'Shared channel draft' }).fill(DRAFT_ONE)
  await expect.poll(async () => (await readOwner(page, OWNER_A)).draft).toBe(DRAFT_ONE)
  await page.getByRole('button', { name: 'Switch owner to principal B' }).click()
  await expect(page.getByTestId('active-owner')).toHaveText(OWNER_B)
  await expect(page.getByTestId('persistence-ready')).toHaveText('ready')
  await expect(page.getByRole('textbox', { name: 'Shared channel draft' })).toHaveValue('')

  await secondTab.getByRole('textbox', { name: 'Shared channel draft' }).fill(DRAFT_TWO)
  await expect
    .poll(async () => (await readOwner(secondTab, OWNER_A)).conflicts.toSorted())
    .toEqual([DRAFT_ONE, DRAFT_TWO].toSorted())
  await expect(page.getByTestId('draft-conflicts').locator('li')).toHaveCount(0)
  await expect(page.getByRole('textbox', { name: 'Shared channel draft' })).toHaveValue('')
  expect(await readOwner(page, OWNER_B)).toMatchObject({ draft: '', candidates: [], conflicts: [] })
})
