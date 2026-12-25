import type { Page } from '@playwright/test'

import { expect, test } from './helpers/app-harness-test'
import { resolve } from 'node:path'

// The group conversation over an in-page stand-in for the addressed-turn routes: what the browser shows
// for qualified Agents, addressing mode, committed order, cancellation, a lost response and a reconnect.
// The same ledger and queue are proven against the real routes and database in
// apps/web/test/integration/addressed-turn-client-convergence.test.ts.

async function open(page: Page, search = '') {
  const path = `/__group-addressing${search}`
  await page.route(
    (url) => url.pathname === '/__group-addressing',
    (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<html><body><div id="harness-root"></div></body></html>',
      })
  )
  await page.goto(path)
  const entry = resolve(process.cwd(), 'apps/web/e2e/helpers/group-addressing-harness-app.tsx')
  await page.addScriptTag({ type: 'module', content: `import '${'/@fs' + entry}'` })
  await expect(page.getByRole('heading', { name: 'Launch review' })).toBeVisible()
}

const picker = (page: Page) =>
  page.getByRole('group', { name: 'Agents your next message addresses' })
const aria = (page: Page) => picker(page).getByRole('button', { name: 'Aria · Acme' })
const guest = (page: Page) =>
  picker(page).getByRole('button', { name: 'Agent 55555555 · Another workspace' })
const addressed = (page: Page) => page.getByRole('list', { name: 'Addressed Agents' })

/** The default payer Settings › Machines › Octy keeps for the harness's workspace. */
const setDefaultPayer = (page: Page, payer: string) =>
  page.evaluate(
    (value) => localStorage.setItem('adea.octy-payer.11111111-0000-4000-8000-0000000000a1', value),
    payer
  )

async function send(page: Page, text: string) {
  const box = page.getByRole('textbox')
  await box.fill(text)
  await box.press('Enter')
  await expect(box).toHaveValue('')
}

test('the group header names every participant with its workspace, the audience and the addressing mode', async ({
  page,
}) => {
  await open(page)
  const roster = page.getByRole('navigation', { name: 'People in this conversation' })
  await expect(roster.getByRole('listitem', { name: 'Aria · Acme' })).toBeVisible()
  await expect(roster.getByRole('listitem', { name: /^Agent 55555555/ })).toContainText(
    'Another workspace'
  )
  await expect(roster).toContainText('Audience: Participants only')
  await expect(roster).toContainText('Next message: No Agent addressed')
  await aria(page).click()
  await expect(roster).toContainText('Next message: Addressing Aria · Acme')
  await guest(page).click()
  await expect(roster).toContainText('Next message: Addressing 2 Agents')
  await aria(page).click()
  await guest(page).click()
  await expect(roster).toContainText('Next message: No Agent addressed')
})

test('the header names the people the server holds, and Manage group shows the same roster with the owner’s controls', async ({
  page,
}) => {
  await open(page)
  const roster = page.getByRole('navigation', { name: 'People in this conversation' })
  // The signed-in person is You; the other person is named from the workspace's member list, not assumed away.
  await expect(roster.getByRole('listitem', { name: 'You' })).toBeVisible()
  await expect(roster.getByRole('listitem', { name: 'Dana' })).toBeVisible()
  await roster.getByRole('button', { name: 'Manage group' }).click()
  const dialog = page.getByRole('dialog', { name: 'Manage Launch review' })
  const participants = dialog.getByRole('list', { name: 'Participants' })
  await expect(participants.getByRole('listitem')).toHaveCount(4)
  await expect(participants).toContainText('You')
  await expect(participants).toContainText('Dana')
  await expect(participants).toContainText('Aria · Acme')
  // The signed-in person owns the workspace, so the controls are there; nothing is saved until they change something.
  await expect(dialog.locator('[data-group-readonly]')).toHaveCount(0)
  await expect(dialog.getByRole('searchbox', { name: 'Add people or agents' })).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
  await expect(dialog).toContainText('New members see messages from when they join.')
})

test('a message with no recipient chosen addresses no one', async ({ page }) => {
  await open(page)
  await send(page, 'Just thinking out loud')
  await expect(page.getByText('Just thinking out loud')).toBeVisible()
  await expect(addressed(page)).toHaveCount(0)
  expect(await page.evaluate(() => window.addressingHarness.calls.address)).toBe(0)
})

test('the group composer has no payer pill; the machine’s default payer rides on the address request', async ({
  page,
}) => {
  await open(page)
  // Who pays is set once in Settings › Machines › Octy, so the composer offers no pill for it.
  await expect(page.getByRole('button', { name: /^Who pays: / })).toHaveCount(0)
  await setDefaultPayer(page, 'byo_api')
  await aria(page).click()
  await send(page, 'Who pays for this one?')
  await expect(addressed(page)).toContainText('Dispatched')
  expect(await page.evaluate(() => window.addressingHarness.calls.payers)).toEqual(['byo_api'])
})

test('an older server without a receipt does not start an address request', async ({ page }) => {
  await open(page)
  await aria(page).click()
  await page.evaluate(() => window.addressingHarness.omitNextAddressReceipt())
  await send(page, 'Message without receipt')
  // A toast, so the composer keeps its place.
  await expect(
    page
      .getByRole('region', { name: /^Notifications/ })
      .getByText('The message was posted, but addressing was not confirmed.')
  ).toBeVisible()
  expect(await page.evaluate(() => window.addressingHarness.calls.address)).toBe(0)
})

test('a retained pending request is not dispatched on reload and can be explicitly retried', async ({
  page,
}) => {
  await page.addInitScript(() => sessionStorage.setItem('seed-pending-address', 'yes'))
  await open(page)
  await expect(addressed(page)).toContainText('Pending admission')
  expect(await page.evaluate(() => window.addressingHarness.calls.address)).toBe(0)
  await addressed(page).getByRole('button', { name: 'Retry admission' }).click()
  await expect(addressed(page)).toContainText('Dispatched')
  expect(await page.evaluate(() => window.addressingHarness.calls.address)).toBe(1)
})

test('a payer picked for a request whose admission failed is kept for a retry after a reload', async ({
  page,
}) => {
  await open(page)
  await setDefaultPayer(page, 'byo_api')
  await aria(page).click()
  await page.evaluate(() => window.addressingHarness.failNextAddressBeforeAdmission())
  await send(page, 'Pay with my key')
  await expect(addressed(page)).toContainText('Pending admission')
  // The payer is retained with the address request itself, not only in this tab's queue.
  expect(await page.evaluate(() => window.addressingHarness.retainedPayers())).toEqual(['byo_api'])

  // A reload empties the queue; the retained request still names the payer, and the retry carries it.
  await page.evaluate(() => sessionStorage.setItem('seed-pending-address', 'byo_api'))
  await open(page)
  await expect(addressed(page)).toContainText('Pending admission')
  await addressed(page).getByRole('button', { name: 'Retry admission' }).click()
  await expect(addressed(page)).toContainText('Dispatched')
  expect(await page.evaluate(() => window.addressingHarness.calls.payers)).toEqual(['byo_api'])
})

test('two recipients are addressed by identity in committed order, and the non-lead one stays visibly unstarted', async ({
  page,
}) => {
  await open(page)
  await aria(page).click()
  await guest(page).click()
  await send(page, 'Can you both review this?')
  const rows = addressed(page).getByRole('listitem')
  await expect(rows).toHaveCount(2)
  await expect(rows.nth(0)).toContainText('1 of 2')
  await expect(rows.nth(0)).toContainText('Aria · Acme')
  await expect(rows.nth(0)).toContainText('Dispatched')
  await expect(rows.nth(1)).toContainText('2 of 2')
  await expect(rows.nth(1)).toContainText('Agent 55555555 · Globex')
  await expect(rows.nth(1)).toContainText('Not started')
  await expect(rows.nth(1)).toContainText('Nothing has started')
  await expect(rows.nth(1)).toContainText('It belongs to another workspace')
  // The recipients travelled as identities on the message, not as typed names.
  expect(await page.evaluate(() => window.addressingHarness.calls.mentions)).toEqual([
    ['44444444-0000-4000-8000-0000000000d4', '55555555-0000-4000-8000-0000000000e5'],
  ])
  // The home workspace learned from the retained turn now qualifies the header too.
  await expect(
    page
      .getByRole('navigation', { name: 'People in this conversation' })
      .getByRole('listitem', { name: 'Agent 55555555 · Globex' })
  ).toBeVisible()
})

test('an Agent of the workspace answers beside the lead, and the silent one says why', async ({
  page,
}) => {
  await open(page, '?own-agent=1')
  await expect(page.locator('[data-group-silent]')).toHaveText([
    'Agent 55555555 · Another workspace: It belongs to another workspace, so it can’t answer here.',
  ])
  await aria(page).click()
  await picker(page).getByRole('button', { name: 'Ben · Acme' }).click()
  await send(page, 'Can you both review this?')
  const rows = addressed(page).getByRole('listitem')
  await expect(rows).toHaveCount(2)
  for (const [index, name] of ['Aria · Acme', 'Ben · Acme'].entries()) {
    await expect(rows.nth(index)).toContainText(name)
    await expect(rows.nth(index)).toContainText('Dispatched')
  }
  // Each runs its own turn, with controls of its own.
  await expect(page.locator('[data-group-lead-turn]')).toHaveCount(2)
})

test('a failed admission leaves a pending claim that can be retried', async ({ page }) => {
  await open(page)
  await aria(page).click()
  await page.evaluate(() => window.addressingHarness.failNextAddressBeforeAdmission())
  await send(page, 'Please answer')
  await expect(addressed(page)).toContainText('Pending admission')
  await expect(addressed(page)).toContainText('Retrying never starts a second turn')
  expect(await page.evaluate(() => window.addressingHarness.turns().length)).toBe(1)
  await addressed(page).getByRole('button', { name: 'Retry admission' }).click()
  await expect(addressed(page)).toContainText('Dispatched')
  await expect(addressed(page)).not.toContainText('Pending admission')
  expect(await page.evaluate(() => window.addressingHarness.turns().length)).toBe(1)
  expect(await page.evaluate(() => window.addressingHarness.calls.address)).toBe(2)
})

test('coming back online retries what was not delivered without another click', async ({
  page,
}) => {
  await open(page)
  await aria(page).click()
  await page.evaluate(() => window.addressingHarness.failNextAddressBeforeAdmission())
  await send(page, 'Please answer')
  await expect(addressed(page)).toContainText('Pending admission')
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(addressed(page)).toContainText('Dispatched')
  expect(await page.evaluate(() => window.addressingHarness.turns().length)).toBe(1)
})

test('a lost response after admission converges on the confirmed turn', async ({ page }) => {
  await open(page)
  await aria(page).click()
  await page.evaluate(() => window.addressingHarness.dropNextAddressResponse())
  await send(page, 'Please answer')
  await expect(addressed(page)).toContainText('Dispatched')
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect
    .poll(() => page.evaluate(() => window.addressingHarness.calls.address))
    .toBeGreaterThanOrEqual(2)
  expect(await page.evaluate(() => window.addressingHarness.turns().length)).toBe(1)
})

test('cancelling a live turn is confirmed by the server and cannot be repeated', async ({
  page,
}) => {
  await open(page)
  await aria(page).click()
  await send(page, 'Please answer')
  await expect(addressed(page)).toContainText('Dispatched')
  await page.getByRole('button', { name: 'Cancel turn for Aria · Acme' }).click()
  await expect(addressed(page)).toContainText('Cancelled')
  await expect(addressed(page)).toContainText('Cancellation was requested from the runtime.')
  await expect(page.getByRole('button', { name: /Cancel turn for/ })).toHaveCount(0)
  expect(await page.evaluate(() => window.addressingHarness.calls.cancel)).toBe(1)
})

test('a reconnect shows the answer, and a newer message shows superseded', async ({ page }) => {
  await open(page)
  await aria(page).click()
  await send(page, 'First question')
  await expect(addressed(page)).toContainText('Dispatched')
  const turnId = await page.evaluate(() => window.addressingHarness.turns()[0]!.id)
  await page.evaluate((id) => window.addressingHarness.answer(id), turnId)
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(addressed(page)).toContainText('Answered')
  // The chosen recipients stay chosen, and the header says so, so a follow-up addresses the same Agent.
  await send(page, 'Second question')
  const lists = addressed(page)
  await expect(lists).toHaveCount(2)
  await aria(page).click()
  await send(page, 'Thinking out loud')
  await expect(lists).toHaveCount(2)
  await page.evaluate(() => window.addressingHarness.humanMessage('A newer message from someone'))
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(lists.last()).toContainText('Superseded')
  await expect(lists.last()).toContainText('A newer message arrived')
})

test('a failed refresh keeps the turns and Cancel with a notice, and an empty read withdraws them', async ({
  page,
}) => {
  await open(page)
  await aria(page).click()
  await send(page, 'Please answer')
  await expect(addressed(page)).toContainText('Dispatched')
  await page.evaluate(() => window.addressingHarness.failReplay(true))
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(
    page
      .getByRole('region', { name: 'Notifications' })
      .getByText('Addressed turns could not be refreshed')
  ).toBeVisible()
  await expect(addressed(page)).toContainText('Dispatched')
  await expect(page.getByRole('button', { name: 'Cancel turn for Aria · Acme' })).toBeVisible()
  // The server answers again, but lists nothing: the turns it withdrew do not linger.
  await page.evaluate(() => window.addressingHarness.failReplay(false))
  await page.evaluate(() => window.addressingHarness.hideTurns(true))
  await page.getByRole('button', { name: 'Retry' }).click()
  await expect(page.getByText('Addressed turns could not be refreshed')).toHaveCount(0)
  await expect(addressed(page)).toHaveCount(0)
  await expect(page.getByRole('button', { name: /Cancel turn for/ })).toHaveCount(0)
})

test('a lost message response retried with the same recipients converges on one message and one turn', async ({
  page,
}) => {
  await open(page)
  await aria(page).click()
  await page.evaluate(() => window.addressingHarness.dropNextMessageResponse())
  const box = page.getByRole('textbox')
  await box.fill('Please answer')
  await box.press('Enter')
  await expect(
    page
      .getByRole('region', { name: /^Notifications/ })
      .getByText('Not sent. Your draft is kept.', { exact: true })
  ).toBeVisible()
  await box.press('Enter')
  await expect(box).toHaveValue('')
  await expect(addressed(page)).toContainText('Dispatched')
  expect(await page.evaluate(() => window.addressingHarness.calls.messages)).toBe(1)
  expect(await page.evaluate(() => window.addressingHarness.turns().length)).toBe(1)
})

test('changing recipients after a lost message response sends the new choice, not a conflicting retry', async ({
  page,
}) => {
  await open(page)
  await aria(page).click()
  await page.evaluate(() => window.addressingHarness.dropNextMessageResponse())
  const box = page.getByRole('textbox')
  await box.fill('Please answer')
  await box.press('Enter')
  await expect(
    page
      .getByRole('region', { name: /^Notifications/ })
      .getByText('Not sent. Your draft is kept.', { exact: true })
  ).toBeVisible()
  await guest(page).click()
  await box.press('Enter')
  await expect(box).toHaveValue('')
  await expect(
    page
      .getByRole('region', { name: /^Notifications/ })
      .getByText('Not sent. Your draft is kept.', { exact: true })
  ).toHaveCount(0)
  const sent = await page.evaluate(() => window.addressingHarness.calls.mentions)
  expect(sent.at(-1)).toEqual([
    '44444444-0000-4000-8000-0000000000d4',
    '55555555-0000-4000-8000-0000000000e5',
  ])
  const rows = addressed(page).last().getByRole('listitem')
  await expect(rows).toHaveCount(2)
})

/** The toast that says the addressed turns are no longer readable, so the composer keeps its place. */
const unavailableToast = (page: Page) =>
  page
    .getByRole('region', { name: /^Notifications/ })
    .getByText('Addressed turns are no longer available to you')

test('a 404 on refresh clears the turns and Cancel, where a 503 kept them', async ({ page }) => {
  await open(page)
  await aria(page).click()
  await send(page, 'Please answer')
  await expect(addressed(page)).toContainText('Dispatched')
  await page.evaluate(() => window.addressingHarness.revokeReader(true))
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(unavailableToast(page)).toBeVisible()
  await expect(addressed(page)).toHaveCount(0)
  await expect(page.getByRole('button', { name: /Cancel turn for/ })).toHaveCount(0)
  // Access returns: a read restores what the server lists.
  await page.evaluate(() => window.addressingHarness.revokeReader(false))
  await page.getByRole('button', { name: 'Read again' }).click()
  await expect(unavailableToast(page)).toHaveCount(0)
  await expect(addressed(page)).toContainText('Dispatched')
})

test('an address response that lands after access was denied restores nothing', async ({
  page,
}) => {
  await open(page)
  await aria(page).click()
  await page.evaluate(() => window.addressingHarness.holdAddress())
  const box = page.getByRole('textbox')
  await box.fill('Please answer')
  await box.press('Enter')
  await expect(box).toHaveValue('')
  // The server has the turn; the reader loses access and learns it from a refresh before the
  // delayed address response arrives.
  await page.evaluate(() => window.addressingHarness.revokeReader(true))
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(unavailableToast(page)).toBeVisible()
  const readsBefore = await page.evaluate(() => window.addressingHarness.calls.list)
  await page.evaluate(() => window.addressingHarness.releaseAddress())
  // The late response lands and its follow-up read runs (and is refused again): wait for that, then
  // check that none of it changed what is shown.
  await expect
    .poll(() => page.evaluate(() => window.addressingHarness.calls.list))
    .toBeGreaterThan(readsBefore)
  await expect(unavailableToast(page)).toBeVisible()
  await expect(addressed(page)).toHaveCount(0)
  await expect(page.getByRole('button', { name: /Cancel turn for/ })).toHaveCount(0)
})

test('the addresser runs their admitted group turn from its own intent, and an offline machine keeps it queued there', async ({
  page,
}) => {
  await open(page)
  await page.evaluate(() => window.addressingHarness.machineOffline(true))
  await aria(page).click()
  await send(page, 'Please run the release checklist')
  await expect(addressed(page)).toContainText('Dispatched')
  const run = addressed(page).getByRole('region', { name: 'Your turn for Aria · Acme' })
  await expect(run).toBeVisible()
  // The controls read this turn's own intent, never the group's latest turn.
  await expect
    .poll(() => page.evaluate(() => window.addressingHarness.leadStatusReads()))
    .toContain('intent-1')
  await expect(run).toContainText('is offline. This turn is queued for it')
  await expect(run).toContainText('Nothing runs on another machine.')
})

test('a turn another member addressed shows its state without run controls', async ({ page }) => {
  await open(page)
  await aria(page).click()
  await send(page, 'Dana asked for this one')
  await expect(addressed(page)).toContainText('Dispatched')
  await page.evaluate(() => {
    const [turn] = window.addressingHarness.turns()
    window.addressingHarness.addressedByOtherMember(turn!.id)
  })
  // The live replay refetches every 3 seconds and folds in the server's attribution.
  await expect(page.getByRole('region', { name: /^Your turn for/ })).toHaveCount(0, {
    timeout: 10_000,
  })
  await expect(addressed(page)).toContainText('Dispatched')
  await expect(addressed(page).getByRole('button', { name: /^Cancel turn/ })).toHaveCount(0)
})

test('a plain member is told who can ask, and still posts', async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem('seed-member-role', 'member'))
  await open(page)
  const section = page.getByRole('region', { name: 'Address Agents' })
  await expect(section).toContainText('Only workspace owners and admins can ask Agents here.')
  await expect(picker(page)).toHaveCount(0)
  await send(page, 'A plain message still posts')
  expect(await page.evaluate(() => window.addressingHarness.calls.messages)).toBe(1)
  expect(await page.evaluate(() => window.addressingHarness.calls.address)).toBe(0)
  expect(await page.evaluate(() => window.addressingHarness.calls.mentions)).toEqual([[]])
})

test('a group left open on running turns reads them ever less often, and no message’s request again', async ({
  page,
}) => {
  await page.clock.install()
  await open(page)
  await guest(page).click()
  await aria(page).click()
  await send(page, 'Both of you, please')
  await expect(addressed(page)).toContainText('Dispatched')
  const calls = () =>
    page.evaluate(() => {
      const { list, requests } = window.addressingHarness.calls
      return { list, requests }
    })
  // The reads that settle a send are over; from here on nothing changes.
  await page.clock.runFor(10_000)
  const settled = await calls()
  await page.clock.runFor(120_000)
  const later = await calls()
  // Every three seconds was forty reads, with one more for every message shown each time.
  expect(later.list - settled.list).toBeGreaterThan(0)
  expect(later.list - settled.list).toBeLessThanOrEqual(6)
  expect(later.requests).toBe(settled.requests)
})
