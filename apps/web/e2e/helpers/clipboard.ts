// The system clipboard as a person reads it back, in every engine the lanes run.
//
// Chromium grants the async clipboard API to the page (`clipboard-read`, `clipboard-write`), so a
// spec reads what a copy wrote with `navigator.clipboard.readText()`. WebKit has no such permission
// (`grantPermissions` refuses the names) and lets a page write the clipboard on a click but never
// read it without a person pasting, so there the text is read the way a person checks a copy:
// pasted with the keyboard into a plain text field, in a scratch page of the same context so no
// handler in the app sees the paste. A text field keeps tabs, runs of spaces and blank lines as
// they are, so the comparison stays byte for byte.
import type { BrowserContext, Page } from '@playwright/test'

/** Lets the page under test write (and, in Chromium, read) the clipboard. */
export async function allowClipboard(context: BrowserContext, browserName: string): Promise<void> {
  if (browserName === 'chromium')
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
}

/** The clipboard's text, as the last copy left it. */
export async function clipboardText(page: Page, browserName: string): Promise<string> {
  if (browserName === 'chromium') return page.evaluate(() => navigator.clipboard.readText())
  const scratch = await page.context().newPage()
  try {
    await scratch.setContent('<textarea aria-label="Paste here"></textarea>')
    const field = scratch.getByRole('textbox', { name: 'Paste here' })
    await field.focus()
    await scratch.keyboard.press('ControlOrMeta+V')
    return await field.inputValue()
  } finally {
    await scratch.close()
  }
}
