import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import { appFrameHolder } from '../../../packages/app-sdk/src/frame-holder'
import { expect, test } from './support/fixtures'

// A downloaded app draws in a frame inside a holder page. Which of the two gets the keys is up to
// the browser, so this runs the real holder in one, with a small page in the app's place.
test.use({ headless: true })

const APP_PAGE = `<input aria-label="First"><input aria-label="Second"><script>
  const [first] = document.querySelectorAll('input')
  addEventListener('focus', () => setTimeout(() => {
    if (document.activeElement === document.body) first.focus()
  }))
</script>`

const attribute = (html: string) => html.replaceAll('&', '&amp;').replaceAll('"', '&quot;')

// A server of its own: a frame in another process can load before a page route reaches it.
async function serve() {
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html')
    if (request.url === '/app') return response.end(APP_PAGE)
    const holder = appFrameHolder({ src: `http://${request.headers.host}/app`, title: 'Focus' })
    response.end(
      `<button>Before</button><iframe title="App" sandbox="allow-scripts allow-forms" srcdoc="${attribute(holder)}"></iframe><button>After</button>`
    )
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
}

test('an app gets the keys each time its view takes the focus', async ({ page }) => {
  const { server, origin } = await serve()
  try {
    await page.goto(origin)
    const inside = page.frameLocator('iframe').frameLocator('iframe')
    const first = inside.getByLabel('First')
    const second = inside.getByLabel('Second')
    await expect(first).toBeVisible()

    let typed = ''
    for (const key of ['a', 'b', 'c']) {
      await page.getByRole('button', { name: 'Before' }).focus()
      await page.locator('iframe').focus()
      await expect.poll(() => first.evaluate((input) => input.ownerDocument.hasFocus())).toBe(true)
      await expect(first).toBeFocused()
      await page.keyboard.type(key)
      typed += key
      await expect(first).toHaveValue(typed)
    }

    await page.keyboard.press('Tab')
    await expect(second).toBeFocused()
    await page.keyboard.type('x')
    await expect(second).toHaveValue('x')
    await page.keyboard.press('Tab')
    await expect(page.getByRole('button', { name: 'After' })).toBeFocused()
  } finally {
    server.closeAllConnections()
    server.close()
  }
})
