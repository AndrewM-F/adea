import { expect, test } from 'bun:test'

import { askToRetryPort } from '../shell/src/port-busy'

test('a held port is named, and the person chooses whether to try again', async () => {
  const shown: string[] = []
  const answer = (response: number) =>
    askToRetryPort(4789, async (box) => {
      shown.push(`${box.message} ${box.detail}`)
      expect(box.buttons[box.cancelId]).toBe('Quit')
      return { response }
    })
  expect(await answer(0)).toBe(true)
  expect(await answer(1)).toBe(false)
  expect(shown[0]).toContain('4789')
})

test('a box that cannot be shown ends the start instead of asking for ever', async () => {
  expect(await askToRetryPort(4789, () => Promise.reject(new Error('no display')))).toBe(false)
})
