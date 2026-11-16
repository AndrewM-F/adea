// How a conversation is named from its first message, and the device choice that picks the style.
import { afterEach, describe, expect, test } from 'bun:test'
import { startCpuBound } from '../../types/tests/support/cpu-time'

const store = new Map<string, string>()
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  },
})

const {
  THREAD_TITLE_KEY,
  conversationTitle,
  setThreadTitleStyle,
  subscribeThreadTitleStyle,
  threadTitleStyle,
  tidyThreadTitle,
  typedThreadTitle,
} = await import('../src/chat/model/thread-title')

afterEach(() => setThreadTitleStyle('typed'))

describe('the naming style', () => {
  test('is typed until changed, kept on the device, and announced', () => {
    expect(threadTitleStyle()).toBe('typed')
    let calls = 0
    const stop = subscribeThreadTitleStyle(() => (calls += 1))
    setThreadTitleStyle('tidy')
    expect(threadTitleStyle()).toBe('tidy')
    expect(store.get(THREAD_TITLE_KEY)).toBe('tidy')
    setThreadTitleStyle('typed')
    expect(store.has(THREAD_TITLE_KEY)).toBe(false)
    expect(calls).toBe(2)
    stop()
  })
})

describe('typed titles', () => {
  test('are the message as written, cut at 80 characters', () => {
    expect(typedThreadTitle('  short one  ')).toBe('short one')
    expect(Array.from(typedThreadTitle('x'.repeat(200)))).toHaveLength(80)
  })
})

describe('tidy titles', () => {
  const cases: ReadonlyArray<readonly [string, string | undefined]> = [
    ['fix the flaky checkout test', 'Fix the flaky checkout test'],
    ['Hey, can you please fix the login redirect?', 'Fix the login redirect'],
    ['Hi! I need you to add a dark mode toggle. Thanks', 'Add a dark mode toggle'],
    ['please review https://github.com/acme/app/pull/12 for me', 'Review github.com for me'],
    ['# Plan the migration\nthen do it', 'Plan the migration'],
    ['```\ncode first\n```\nwhy does this throw', 'Code first'],
    ['- [the docs](https://example.com/docs) are out of date', 'The docs are out of date'],
    ['**Rename** the `userId` field.  Then update docs.', 'Rename the userId field'],
    ['   ', undefined],
    ['please', undefined],
  ]
  for (const [text, expected] of cases)
    test(`${JSON.stringify(text)} -> ${JSON.stringify(expected)}`, () => {
      expect(tidyThreadTitle(text)).toBe(expected)
    })

  test('stops at 48 characters on a word and marks the cut', () => {
    const title = tidyThreadTitle(
      'refactor the conversation store so that every reducer is a pure function with tests'
    )!
    expect(title).toBe('Refactor the conversation store so that every…')
    expect(Array.from(title).length).toBeLessThanOrEqual(49)
  })

  test('cuts a single very long word at the limit', () => {
    const title = tidyThreadTitle('x'.repeat(100))!
    expect(Array.from(title)).toHaveLength(49)
    expect(title.endsWith('…')).toBe(true)
  })
})

describe('the title a conversation gets', () => {
  test('follows the style, and falls back to the conversation name when there is no message', () => {
    expect(conversationTitle('please fix the build', 'Aurora', 'tidy')).toBe('Fix the build')
    expect(conversationTitle('please fix the build', 'Aurora', 'typed')).toBe(
      'please fix the build'
    )
    expect(conversationTitle('please fix the build', 'Aurora', 'default')).toBe('Aurora')
    expect(conversationTitle(undefined, 'Aurora', 'tidy')).toBe('Aurora')
    expect(conversationTitle('please', 'Aurora', 'tidy')).toBe('please')
  })
})

describe('typed titles of long prompts', () => {
  test('read only the start of the prompt', () => {
    // Every projection names each conversation again; a 64 KiB prompt used to be split
    // into an array of every code point (about 0.85 ms) to keep the first 80.
    const prompt = `${'🙂'.repeat(10)}${'word '.repeat(13_000)}`
    const stop = startCpuBound()
    for (let index = 0; index < 200; index += 1) conversationTitle(prompt, 'Aurora', 'typed')
    expect(stop()).toBeLessThan(25)
    expect(conversationTitle(prompt, 'Aurora', 'typed')).toBe(
      `${'🙂'.repeat(10)}${'word '.repeat(13)}word`
    )
  })
})
