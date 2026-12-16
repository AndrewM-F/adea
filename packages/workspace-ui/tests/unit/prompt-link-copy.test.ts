// Copy prompt link (adea#398): the draft rides in the fragment, and a draft shaped like a credential
// is never put on the clipboard.
import { expect, test } from 'bun:test'

import { copyPromptLink } from '../../src/prompt-link-copy'
import { decodePromptLinkHash } from '@adea-ai/types/prompt-link'

test('copies a link whose fragment opens the same draft', async () => {
  const written: string[] = []
  const outcome = await copyPromptLink(
    'Review the open MRs',
    (payload) => `https://adea.dev/#prompt/v1/${payload}`,
    async (text) => void written.push(text)
  )
  expect(outcome.ok).toBe(true)
  expect(written).toHaveLength(1)
  const url = new URL(written[0]!)
  expect(url.pathname).toBe('/')
  expect(url.search).toBe('')
  expect(decodePromptLinkHash(url.hash)).toEqual({
    ok: true,
    link: { prompt: 'Review the open MRs' },
  })
})

test('a draft holding a token is refused and nothing is written', async () => {
  const written: string[] = []
  const fake = ['ghp', 'a'.repeat(36)].join('_')
  const outcome = await copyPromptLink(
    `deploy with ${fake}`,
    (payload) => payload,
    async (text) => void written.push(text)
  )
  expect(outcome).toEqual({
    ok: false,
    message: 'The draft looks like it holds a token or key, so it was not shared.',
  })
  expect(written).toEqual([])
})
