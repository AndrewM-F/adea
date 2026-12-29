import { readFileSync, writeFileSync } from 'node:fs'

import { expect, test } from '@playwright/test'

import {
  headlessShellUnavailable,
  prepareHeadlessShell,
  startHeadlessShell,
  type HeadlessShell,
} from './helpers/headless-shell'

// A fresh install goes to the network only when the person asks for something that needs it. The
// Windows installer check holds the app to that after the version is tagged, and a version it
// refuses can never be published (0.174.0: listing the models started the Pi Roam download). This
// finds it before the tag, on the shell's own code. The one read that check allows is the update feed.
const ALLOWED = ['GET https://adea.dev/releases/adea/channels/stable.json']
// The refused download came two seconds after the start.
const WATCH_MS = 15_000

test.skip(process.platform === 'win32', 'the headless shell is Linux and macOS only')
test.beforeAll(async () => {
  test.setTimeout(600_000)
  await prepareHeadlessShell()
})

let shell: HeadlessShell | undefined
test.afterEach(async () => {
  await shell?.stop()
  shell = undefined
})

test('a first start makes no request of its own to the network', async ({ page }, testInfo) => {
  test.setTimeout(120_000)
  const missing = headlessShellUnavailable()
  if (missing) throw new Error(`the real-runtime lane cannot start: ${missing}`)
  const fetchLog = testInfo.outputPath('fetches.txt')
  writeFileSync(fetchLog, '')
  // Auto saves no preference: the shell starts on an empty data directory, as after an install.
  shell = await startHeadlessShell(5120, { fetchLog, worktrees: 'auto' })
  const fromPage: string[] = []
  page.on('request', (request) => {
    if (/^(https?|wss?):/.test(request.url()) && new URL(request.url()).host !== '127.0.0.1:5120')
      fromPage.push(request.url())
  })
  await page.goto(shell.origin)
  await expect(page.getByRole('main').or(page.getByRole('dialog')).first()).toBeVisible({
    timeout: 60_000,
  })
  await page.waitForTimeout(WATCH_MS)
  const fromShell = readFileSync(fetchLog, 'utf8').split('\n').filter(Boolean)
  expect(fromShell.filter((line) => !ALLOWED.includes(line))).toEqual([])
  expect(fromPage).toEqual([])
})
