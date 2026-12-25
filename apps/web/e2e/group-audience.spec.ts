import { expect, type Locator, type Page } from '@playwright/test'
import axe from 'axe-core'
import { resolve } from 'node:path'
import { test } from './helpers/app-harness-test'

// The manage-group dialog over an in-page stand-in for the server. Every identity is synthetic. What the
// browser shows for the real roster, the member picker, same-named Agents, the member menu, narrow layouts,
// stale versions, revoked access, workspace and account switches and duplicate submission is proven here; the server rules themselves are proven against
// the real routes and database in apps/web/test/integration/group-channel-routes.test.ts.

const ids = {
  acme: '11111111-0000-4000-8000-0000000000a1',
  alexAdmin: '44444444-0000-4000-8000-0000000000d2',
  alexMember: '44444444-0000-4000-8000-0000000000d1',
  ariaAcme: '5a1c0e11-0000-4000-8000-0000000000e1',
  ariaGlobex: '9f20b7c4-0000-4000-8000-0000000000e2',
  existingGroup: '33333333-0000-4000-8000-0000000000c3',
  globex: '22222222-0000-4000-8000-0000000000b2',
  sam: '44444444-0000-4000-8000-0000000000d3',
}
const EARLIER_SECRET = 'Q3 acquisition target is Initech'

async function open(page: Page) {
  const path = '/__group-audience'
  await page.route('**' + path, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<html lang="en"><head><title>Group audience</title></head><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto(path)
  const entry = resolve(process.cwd(), 'apps/web/e2e/helpers/group-audience-harness-app.tsx')
  await page.addScriptTag({ type: 'module', content: `import '${'/@fs' + entry}'` })
  await expect(page.getByRole('button', { name: 'Open manage' })).toBeVisible()
}

// The shared checkbox paints its own control over a visually hidden input, so a person clicks the row.
const toggle = async (box: Locator) => {
  const labelId = await box.getAttribute('aria-labelledby')
  await box.page().locator(`[id="${labelId}"]`).click()
}
const dialog = (page: Page) => page.getByRole('dialog')
// Outcomes are toasts, so the roster under them keeps its place.
const toasts = (page: Page) => page.getByRole('region', { name: /^Notifications/ })
const savedToast = (page: Page) =>
  toasts(page).getByText('Saved. The members shown are what the server now holds.', {
    exact: true,
  })
const harness = <T, A = undefined>(page: Page, run: (arg: A) => T, arg?: A) =>
  page.evaluate(run, arg as A)
const people = (page: Page) => dialog(page).locator('[data-audience-people]')
const agents = (page: Page) => dialog(page).locator('[data-audience-agents]')
const roster = (page: Page, label: string) => dialog(page).getByRole('list', { name: label })
const participants = (page: Page) => roster(page, 'Participants')
// The primary footer action: "Add N" when the draft only adds, "Save" otherwise, "Try again" after a failure.
const saveButton = (page: Page) =>
  dialog(page).getByRole('button', { name: /^(Add \d+|Save|Try again)$/ })
/** Opens a member's options menu and chooses one of its items. */
async function memberAction(page: Page, label: string, item: string) {
  await participants(page)
    .getByRole('button', { name: `Options for ${label}` })
    .click()
  await page.getByRole('menuitem', { name: item, exact: true }).click()
}

async function openManage(page: Page) {
  await open(page)
  await page.getByRole('button', { name: 'Open manage' }).click()
  await expect(dialog(page)).toBeVisible()
}

test('the manage dialog shows the roster the server holds, one row each with a role sub-line', async ({
  page,
}) => {
  await openManage(page)
  await expect(dialog(page)).toHaveAccessibleName('Manage Launch review')
  await expect(dialog(page)).toContainText('3 members')
  await expect(participants(page).getByRole('listitem')).toHaveCount(3)
  await expect(participants(page)).toContainText('You')
  await expect(
    participants(page).locator(`[data-roster-key="user:${ids.alexMember}"]`)
  ).toContainText('Member')
  const aria = participants(page).locator(`[data-roster-key="agent:${ids.ariaAcme}"]`)
  await expect(aria).toContainText('Aria · Acme')
  // An Agent row carries its short id, so same-named Agents read apart.
  await expect(aria.locator('code')).toHaveText('5a1c')
  await expect(dialog(page).locator('[data-group-draft-summary]')).toHaveText(
    'New members see messages from when they join.'
  )
  // Nothing from before anyone joined is anywhere in the dialog.
  expect(await dialog(page).innerText()).not.toContain(EARLIER_SECRET)
  expect(await page.locator('body').innerText()).toContain(EARLIER_SECRET)
  expect(JSON.stringify(await harness(page, () => window.audienceHarness.calls))).not.toContain(
    EARLIER_SECRET
  )
})

test('the picker offers the tenant’s people and Agents not yet in the group, grouped and told apart by identity', async ({
  page,
}) => {
  await openManage(page)
  // Alex · Member and Morgan (You) are in the group already; Alex · Admin and Sam can be added.
  await expect(people(page).getByRole('checkbox')).toHaveCount(2)
  await expect(people(page).getByRole('checkbox', { name: /^Alex · Admin$/ })).toBeVisible()
  await expect(people(page).getByRole('checkbox', { name: /^Sam$/ })).toBeVisible()
  await expect(agents(page).getByRole('checkbox')).toHaveCount(2)
  await expect(agents(page).getByRole('checkbox', { name: /^Aria · Globex$/ })).toBeVisible()
  await expect(
    agents(page).getByRole('checkbox', { name: /^Aria · Acme · Agent c3d4e5f6$/ })
  ).toBeVisible()
  await expect(agents(page)).toContainText('the workspace and short id tell them apart')
  await expect(
    dialog(page).getByRole('searchbox', { name: 'Add people or agents' })
  ).toHaveAttribute('placeholder', 'Add people or agents…')
})

test('a pick shows as a removable token and a highlighted row, and the search narrows the results', async ({
  page,
}) => {
  await openManage(page)
  await toggle(agents(page).getByRole('checkbox', { name: 'Aria · Globex' }))
  await toggle(people(page).getByRole('checkbox', { name: 'Sam' }))
  const tokens = dialog(page).locator('[data-member-token]')
  await expect(tokens).toHaveCount(2)
  await expect(dialog(page).locator(`[data-choice-key="agent:${ids.ariaGlobex}"]`)).toHaveAttribute(
    'data-choice-selected',
    ''
  )
  await expect(saveButton(page)).toHaveText('Add 2')
  await expect(dialog(page).locator('[data-group-draft-summary]')).toHaveText('2 to add')
  // The pick is also listed under Members as being added.
  await expect(participants(page).locator('[data-roster-tag="adding"]')).toHaveCount(2)

  await dialog(page).getByRole('button', { name: 'Remove Sam from your selection' }).click()
  await expect(tokens).toHaveCount(1)
  await expect(people(page).getByRole('checkbox', { name: 'Sam' })).not.toBeChecked()

  const search = dialog(page).getByRole('searchbox', { name: 'Add people or agents' })
  await search.fill('globex')
  await expect(agents(page).getByRole('checkbox')).toHaveCount(1)
  await expect(people(page)).toContainText('Nobody matches.')
  // The Agent short id is searchable too.
  await search.fill('c3d4')
  await expect(agents(page).getByRole('checkbox', { name: /c3d4e5f6/ })).toBeVisible()

  // Cancel drops the draft without closing.
  await dialog(page).getByRole('button', { name: 'Cancel' }).click()
  await expect(tokens).toHaveCount(0)
  await expect(dialog(page)).toBeVisible()
})

test('a manager sees access dates, shares earlier messages, and revokes access from the member menu (#1178)', async ({
  page,
}) => {
  await open(page)
  await page.getByRole('button', { name: 'Open group access' }).click()
  await expect(dialog(page)).toBeVisible()
  await expect(participants(page).getByText(/ · joined /)).toHaveCount(3)
  // A foreign Agent the server listed can be picked; picking it enlists nothing until saved.
  await expect(agents(page).getByRole('checkbox', { name: /Scout/ })).toBeVisible()

  await participants(page).getByRole('button', { name: 'Options for Alex · Member' }).click()
  await expect(page.getByRole('menuitem')).toHaveText([
    'Share earlier messages',
    'Stop sharing earlier messages',
    'Revoke access',
    'Remove from group',
  ])
  await page.getByRole('menuitem', { name: 'Share earlier messages' }).click()
  await expect(
    toasts(page).getByText('Alex · Member can now read earlier messages.', { exact: true })
  ).toBeVisible()

  await memberAction(page, 'Alex · Member', 'Revoke access')
  await expect(dialog(page).locator('[data-group-revoke-notice]')).toContainText(
    'Jobs they already started keep running'
  )
  await participants(page).getByRole('button', { name: 'Revoke now: Alex · Member' }).click()
  await expect(
    toasts(page).getByText('Alex · Member no longer has access.', { exact: true })
  ).toBeVisible()
  await expect(
    participants(page).locator(`[data-roster-key="user:${ids.alexMember}"]`)
  ).toContainText('access revoked')
  // A revoked member offers no more access actions, only removal.
  await participants(page).getByRole('button', { name: 'Options for Alex · Member' }).click()
  await expect(page.getByRole('menuitem')).toHaveText(['Remove from group'])
  await page.keyboard.press('Escape')

  const { grants } = await harness(page, () => window.audienceHarness.calls)
  expect(grants).toEqual([
    {
      action: 'share',
      expiresInMs: 30 * 24 * 60 * 60 * 1000,
      participant: { kind: 'user', userId: ids.alexMember },
    },
    { action: 'revoke', participant: { kind: 'user', userId: ids.alexMember } },
  ])
  expect(JSON.stringify(grants)).not.toMatch(/grantId|revision|issuedAt/)
  expect(await dialog(page).innerText()).not.toContain(EARLIER_SECRET)
})

test('the keyboard keeps its place through a member menu and a revoke', async ({ page }) => {
  await open(page)
  await page.getByRole('button', { name: 'Open group access' }).click()
  const options = participants(page).getByRole('button', { name: 'Options for Alex · Member' })
  const choose = async (item: string) => {
    await options.press('Enter')
    await page.getByRole('menuitem', { name: item, exact: true }).press('Enter')
  }
  await expect(options).toBeVisible()
  await choose('Remove from group')
  await expect(options).toBeFocused()
  await choose('Keep in group')
  await expect(options).toBeFocused()

  const revoke = participants(page).getByRole('button', { name: 'Revoke now: Alex · Member' })
  await choose('Revoke access')
  await expect(revoke).toBeFocused()
  await participants(page).getByRole('button', { name: 'Cancel' }).press('Enter')
  await expect(options).toBeFocused()
  await choose('Revoke access')
  await revoke.press('Enter')
  await expect(
    participants(page).locator(`[data-roster-key="user:${ids.alexMember}"]`)
  ).toContainText('access revoked')
  await expect(options).toBeFocused()
})

test('adding and removing saves against the version seen, naming everyone who stays', async ({
  page,
}) => {
  await openManage(page)
  await toggle(agents(page).getByRole('checkbox', { name: 'Aria · Globex' }))
  await memberAction(page, 'Alex · Member', 'Remove from group')
  await expect(dialog(page).locator('[data-group-draft-summary]')).toHaveText(
    '1 to add, 1 to remove'
  )
  await expect(participants(page).locator('[data-roster-tag="removing"]')).toHaveText('Removing')
  await expect(participants(page).locator('[data-roster-tag="adding"]')).toHaveText('Adding')
  await expect(dialog(page).locator('[data-group-removal-notice]')).toContainText(
    'Jobs they started keep running, and kept records stay'
  )
  await expect(saveButton(page)).toHaveText('Save')
  await saveButton(page).click()
  await expect(savedToast(page)).toBeVisible()
  const { saves } = await harness(page, () => window.audienceHarness.calls)
  expect(saves).toHaveLength(1)
  expect(saves[0]!.expectedVersion).toBe(4)
  expect(saves[0]!.selection.humans.toSorted()).toEqual(['44444444-0000-4000-8000-0000000000d9'])
  expect(saves[0]!.selection.agents.toSorted((a, b) => a.agentId.localeCompare(b.agentId))).toEqual(
    [
      { agentId: ids.ariaAcme, workspaceId: ids.acme },
      { agentId: ids.ariaGlobex, workspaceId: ids.globex },
    ].toSorted((a, b) => a.agentId.localeCompare(b.agentId))
  )
  expect(JSON.stringify(saves[0])).not.toMatch(/grant|revision|issuedAt|expiresAt/i)
  await expect(participants(page).getByRole('listitem')).toHaveCount(3)
  await expect(participants(page)).not.toContainText('Alex · Member')
})

test('a removal can be taken back from the same menu before saving', async ({ page }) => {
  await openManage(page)
  await memberAction(page, 'Alex · Member', 'Remove from group')
  await memberAction(page, 'Alex · Member', 'Keep in group')
  await expect(participants(page).locator('[data-roster-tag]')).toHaveCount(0)
  await expect(saveButton(page)).toBeDisabled()
})

test('a group that changes under an open draft keeps the draft and asks for a review before saving', async ({
  page,
}) => {
  await openManage(page)
  await toggle(agents(page).getByRole('checkbox', { name: 'Aria · Globex' }))
  await harness(page, () => window.audienceHarness.concurrentEdit())
  const stale = dialog(page).locator('[data-group-stale]')
  await expect(stale).toBeVisible()
  await expect(toasts(page)).toContainText(
    'Sam joined while you were editing. Your changes are kept.'
  )
  await expect(participants(page).locator('[data-roster-tag="new"]')).toHaveText('New')
  await expect(saveButton(page)).toBeDisabled()
  await expect(agents(page).getByRole('checkbox', { name: 'Aria · Globex' })).toBeChecked()
  await dialog(page).getByRole('button', { name: 'Review updated roster' }).click()
  await expect(stale).toHaveCount(0)
  await expect(participants(page)).toContainText('Sam')
  await saveButton(page).click()
  await expect(savedToast(page)).toBeVisible()
  const { saves } = await harness(page, () => window.audienceHarness.calls)
  expect(saves).toHaveLength(1)
  expect(saves[0]!.expectedVersion).toBe(5)
  expect(saves[0]!.selection.humans).toContain(ids.sam)
})

test('a stale version the page was not told about is refused, the draft stays, and the host re-reads', async ({
  page,
}) => {
  await openManage(page)
  await toggle(agents(page).getByRole('checkbox', { name: 'Aria · Globex' }))
  await harness(page, () => window.audienceHarness.nextSaveIsStale())
  await saveButton(page).click()
  await expect(toasts(page)).toContainText('Your changes are kept')
  await expect(agents(page).getByRole('checkbox', { name: 'Aria · Globex' })).toBeChecked()
  expect((await harness(page, () => window.audienceHarness.calls)).staleReads).toBe(1)
  // The re-read group (version 5) arrives and is reviewed before anything is sent again.
  await expect(dialog(page).locator('[data-group-stale]')).toBeVisible()
  await expect(saveButton(page)).toBeDisabled()
})

test('someone who is not an owner or admin sees the members and a one-line reason', async ({
  page,
}) => {
  await open(page)
  await harness(page, () => window.audienceHarness.setRole('member'))
  await page.getByRole('button', { name: 'Open manage' }).click()
  await expect(dialog(page).locator('[data-group-readonly]')).toHaveText(
    'Only owners and admins can change members.'
  )
  await expect(participants(page).getByRole('listitem')).toHaveCount(3)
  await expect(dialog(page).locator('[data-member-picker]')).toHaveCount(0)
  await expect(saveButton(page)).toHaveCount(0)
  await expect(dialog(page).getByRole('button', { name: /^Options for / })).toHaveCount(0)
  await expect(dialog(page).getByText('Close', { exact: true })).toBeVisible()
})

test('an archived group shows its members read-only and says why', async ({ page }) => {
  await open(page)
  await harness(page, () => window.audienceHarness.setArchived(true))
  await page.getByRole('button', { name: 'Open manage' }).click()
  await expect(dialog(page)).toContainText('3 members · Archived')
  await expect(dialog(page).locator('[data-group-readonly]')).toHaveText(
    'Archived conversations can’t change members.'
  )
  await expect(dialog(page).locator('[data-member-picker]')).toHaveCount(0)
  await expect(dialog(page).getByRole('button', { name: /^Options for / })).toHaveCount(0)
})

for (const [label, mode] of [
  ['not available (404)', undefined],
  ['signed out (401)', 'unauthorized'],
  ['forbidden (403)', 'forbidden'],
] as const) {
  test(`access ended while editing (${label}) hides the group's title and roster and shows nothing as saved`, async ({
    page,
  }) => {
    await openManage(page)
    await expect(dialog(page)).toContainText('Launch review')
    await toggle(agents(page).getByRole('checkbox', { name: 'Aria · Globex' }))
    if (mode) await harness(page, (m) => window.audienceHarness.nextSave(m), mode)
    else
      await harness(page, () =>
        window.audienceHarness.dropMember('44444444-0000-4000-8000-0000000000d9')
      )
    await saveButton(page).click()
    await expect(dialog(page).locator('[data-group-failure="unavailable"]')).toContainText(
      'Nothing was changed'
    )
    // Nothing retained about the group stays on screen: not its name, its people, or the choices.
    await expect(dialog(page)).not.toContainText('Launch review')
    await expect(dialog(page)).not.toContainText('Alex')
    await expect(dialog(page)).not.toContainText('Sam')
    await expect(dialog(page)).not.toContainText('Aria')
    await expect(dialog(page).getByRole('list', { name: 'Participants' })).toHaveCount(0)
    await expect(savedToast(page)).toHaveCount(0)
    await expect(saveButton(page)).toHaveCount(0)
    await expect(
      dialog(page).getByRole('heading', { name: 'Manage group', level: 2 })
    ).toBeVisible()
    await expect(dialog(page).getByText('Close', { exact: true })).toBeVisible()
  })
}

// Where the person can go while an answer is pending: another account or another workspace. Each is
// tried as a round trip, because coming back to where a send started is not the same screen it belongs to.
const moves = {
  account: {
    away: () => window.audienceHarness.switchAccount('44444444-0000-4000-8000-0000000000d1'),
    back: () => window.audienceHarness.switchAccount('44444444-0000-4000-8000-0000000000d9'),
  },
  workspace: {
    away: () => window.audienceHarness.switchWorkspace('22222222-0000-4000-8000-0000000000b2'),
    back: () => window.audienceHarness.switchWorkspace('11111111-0000-4000-8000-0000000000a1'),
  },
}

for (const [name, move] of Object.entries(moves)) {
  test(`a roster save answered after the ${name} changed is never shown as saved`, async ({
    page,
  }) => {
    await openManage(page)
    await toggle(agents(page).getByRole('checkbox', { name: 'Aria · Globex' }))
    await harness(page, () => window.audienceHarness.nextSave('hold'))
    await saveButton(page).click()
    await expect(saveButton(page).locator('[data-slot="spinner"]')).toBeVisible()
    await page.evaluate(move.away)
    await page.evaluate(move.back)
    await harness(page, () => window.audienceHarness.releaseSave())
    await page.waitForTimeout(300)
    // The save did reach the server and is kept there, but nothing here claims it as this screen's save.
    await expect(savedToast(page)).toHaveCount(0)
    await expect(dialog(page).locator('[data-member-token]')).toHaveCount(0)
  })
}

test('a roster save answered after another group was opened is never shown as saved', async ({
  page,
}) => {
  await openManage(page)
  await toggle(agents(page).getByRole('checkbox', { name: 'Aria · Globex' }))
  await harness(page, () => window.audienceHarness.nextSave('hold'))
  await saveButton(page).click()
  await expect(saveButton(page).locator('[data-slot="spinner"]')).toBeVisible()
  await harness(page, () => window.audienceHarness.switchGroup('other'))
  await harness(page, () => window.audienceHarness.releaseSave())
  await page.waitForTimeout(300)
  await expect(savedToast(page)).toHaveCount(0)
  await expect(dialog(page)).toContainText('Offsite plan')
  // Coming back to the first group does not revive the answer either.
  await harness(page, () => window.audienceHarness.switchGroup('original'))
  await page.waitForTimeout(100)
  await expect(savedToast(page)).toHaveCount(0)
})

test('a save whose answer was lost after the server kept it says so, re-reads the group and does not save twice', async ({
  page,
}) => {
  await openManage(page)
  await toggle(agents(page).getByRole('checkbox', { name: 'Aria · Globex' }))
  await harness(page, () => window.audienceHarness.nextSave('lost'))
  await saveButton(page).click()
  const failure = toasts(page)
  await expect(failure).toContainText('not known whether your changes were saved')
  // A manage retry is not "the same request": it is checked against the current version.
  await expect(failure).toContainText('current version')
  await expect(failure).not.toContainText('same request')
  await expect(failure).not.toContainText('second group')
  const { staleReads } = await harness(page, () => window.audienceHarness.calls)
  expect(staleReads).toBeGreaterThanOrEqual(1)
  // The group was re-read: the committed save shows up as a change to review, and nothing is sent again.
  await expect(dialog(page).locator('[data-group-stale]')).toBeVisible()
  await expect(toasts(page)).toContainText('Aria · Globex joined')
  await expect(dialog(page).getByRole('button', { name: 'Try again' })).toBeDisabled()
  await dialog(page).getByRole('button', { name: 'Review updated roster' }).click()
  await expect(dialog(page).locator('[data-group-draft-summary]')).toHaveText(
    'New members see messages from when they join.'
  )
  await expect(participants(page)).toContainText('Aria · Globex')
  const calls = await harness(page, () => window.audienceHarness.calls)
  expect(calls.saves).toHaveLength(1)
})

test('a save lost before the server saw it is retried against the current version, and a conflict then is explained honestly', async ({
  page,
}) => {
  await openManage(page)
  await toggle(agents(page).getByRole('checkbox', { name: 'Aria · Globex' }))
  await harness(page, () => window.audienceHarness.nextSave('lost-before'))
  await saveButton(page).click()
  await expect(toasts(page)).toContainText('current version')
  // Meanwhile someone else's write lands first, which this page has not been told about.
  await harness(page, () => window.audienceHarness.nextSaveIsStale())
  await dialog(page).getByRole('button', { name: 'Try again' }).click()
  await expect(toasts(page)).toContainText(
    'Your earlier save may have gone through, or someone else may have edited it'
  )
  const { saves } = await harness(page, () => window.audienceHarness.calls)
  expect(saves).toHaveLength(2)
})

test('closing the manage dialog while a save is pending means a later answer shows nothing', async ({
  page,
}) => {
  await openManage(page)
  await toggle(agents(page).getByRole('checkbox', { name: 'Aria · Globex' }))
  await harness(page, () => window.audienceHarness.nextSave('hold'))
  await saveButton(page).click()
  await expect(saveButton(page).locator('[data-slot="spinner"]')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog(page)).toHaveCount(0)
  await page.getByRole('button', { name: 'Open manage' }).click()
  await expect(dialog(page)).toBeVisible()
  await harness(page, () => window.audienceHarness.releaseSave())
  await page.waitForTimeout(300)
  // The save did reach the server and is kept there, but the reopened dialog does not claim it as a save.
  await expect(savedToast(page)).toHaveCount(0)
  await expect(dialog(page).locator('[data-member-token]')).toHaveCount(0)
})

test('a group from another workspace shows nothing about it', async ({ page }) => {
  await openManage(page)
  await harness(page, () =>
    window.audienceHarness.switchWorkspace('22222222-0000-4000-8000-0000000000b2')
  )
  await expect(dialog(page).locator('[data-group-failure="unavailable"]')).toContainText(
    'different workspace'
  )
  await expect(dialog(page).getByRole('list', { name: 'Participants' })).toHaveCount(0)
})

test('removing every person is refused before anything is sent', async ({ page }) => {
  await openManage(page)
  await memberAction(page, 'You', 'Remove from group')
  await memberAction(page, 'Alex · Member', 'Remove from group')
  await saveButton(page).click()
  await expect(toasts(page)).toContainText('A group needs at least one person')
  expect((await harness(page, () => window.audienceHarness.calls)).saves).toHaveLength(0)
})

test('the member menu and picker work by keyboard', async ({ page }) => {
  await openManage(page)
  const search = dialog(page).getByRole('searchbox', { name: 'Add people or agents' })
  await search.focus()
  await page.keyboard.type('sam')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Space')
  await expect(people(page).getByRole('checkbox', { name: 'Sam' })).toBeChecked()
  const options = participants(page).getByRole('button', { name: 'Options for Alex · Member' })
  await options.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('menuitem', { name: 'Remove from group' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(options).toBeFocused()
})

test.describe('narrow layout', () => {
  test.use({ viewport: { height: 640, width: 360 } })

  test('the manage dialog fits 360px wide with no sideways scroll', async ({ page }) => {
    await openManage(page)
    await toggle(agents(page).getByRole('checkbox', { name: 'Aria · Globex' }))
    await toggle(people(page).getByRole('checkbox', { name: /Alex · Admin/ }))
    const manage = await dialog(page).evaluate((element) => ({
      client: element.clientWidth,
      scroll: element.scrollWidth,
      viewport: window.innerWidth,
    }))
    expect(manage.scroll).toBeLessThanOrEqual(manage.client)
    expect(manage.client).toBeLessThanOrEqual(manage.viewport)
    await saveButton(page).scrollIntoViewIfNeeded()
    await expect(saveButton(page)).toBeVisible()
  })
})

// Axe over the states a person actually meets, with the shared WCAG 2.2 AA tag set the other dialogs use.
async function violations(page: Page) {
  await page.addScriptTag({ content: axe.source })
  const result = await page.evaluate(async () => {
    const audit = window as unknown as {
      axe: {
        run: (
          context: Document,
          options: object
        ) => Promise<{ violations: { id: string; nodes: { target: string[] }[] }[] }>
      }
    }
    return audit.axe.run(document, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] },
    })
  })
  return result.violations.map(({ id, nodes }) => ({
    id,
    targets: nodes.map(({ target }) => target),
  }))
}

test('the manage dialog has no accessibility violations: drafted and stale', async ({ page }) => {
  await openManage(page)
  await toggle(agents(page).getByRole('checkbox', { name: 'Aria · Globex' }))
  await memberAction(page, 'Alex · Member', 'Remove from group')
  expect(await violations(page)).toEqual([])
  await page.evaluate(() => window.audienceHarness.concurrentEdit())
  await expect(dialog(page).locator('[data-group-stale]')).toBeVisible()
  expect(await violations(page)).toEqual([])
})
