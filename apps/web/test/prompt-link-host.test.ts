import { expect, test } from 'bun:test'
import { encodePromptLink } from '@adea-ai/types/prompt-link'

import { promisesSettled, until } from '../../../packages/dev-view/tests/until'
import { closePromptLinkReview, watchPromptLinks } from '../src/lib/prompt-link-host'

const PROMPT = 'Look at the failing build'

function fakeWindow(hash: string) {
  const win = Object.assign(new EventTarget(), {
    location: { hash, pathname: '/', search: '' },
    history: {
      state: null,
      replaceState() {
        win.location.hash = ''
      },
    },
  })
  return win as unknown as Window
}

test('a prompt link under review follows the window to its signed-in workspace, until it is closed', async () => {
  const built = encodePromptLink({ prompt: PROMPT })
  const win = fakeWindow(`#prompt/v1/${built.payload}`)
  /** Mounts a workspace's watcher and keeps the prompts it is given. */
  const mount = () => {
    const shown: string[] = []
    const stop = watchPromptLinks(win, (result) =>
      shown.push(result.ok ? result.link.prompt : result.reason)
    )
    return { shown, stop }
  }

  const local = mount()
  await until(() => local.shown.length > 0, 'the review in the local workspace', 10_000)
  expect(local.shown).toEqual([PROMPT])
  local.stop()

  const signedIn = mount()
  await promisesSettled()
  expect(signedIn.shown).toEqual([PROMPT])
  closePromptLinkReview()
  signedIn.stop()

  const later = mount()
  await promisesSettled()
  expect(later.shown).toEqual([])
  later.stop()
})

test('an address change that carries no link does not give the one under review again', async () => {
  const built = encodePromptLink({ prompt: PROMPT })
  const win = fakeWindow(`#prompt/v1/${built.payload}`)
  const shown: unknown[] = []
  const stop = watchPromptLinks(win, (result) => shown.push(result))
  await until(() => shown.length > 0, 'the review', 10_000)
  win.location.hash = '#elsewhere'
  win.dispatchEvent(new Event('hashchange'))
  await promisesSettled()
  expect(shown).toHaveLength(1)
  closePromptLinkReview()
  stop()
})
