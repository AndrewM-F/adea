/*
 * Keeps old views from coming back after a redesign. Twice an empty chat in Dev view kept its own
 * older design ("ADEA CHAT / Start a conversation", "What should we build in <project>?") after
 * Agent view's new conversation replaced it. Every empty conversation now asks Agent view's one
 * question, and the retired headings and unstyled pages fail here.
 */
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dir, '..', '..')
const sources = [
  ...new Bun.Glob('apps/web/src/**/*.tsx').scanSync({ cwd: root }),
  ...new Bun.Glob('packages/*/src/**/*.{ts,tsx}').scanSync({ cwd: root }),
].map((path) => ({ path, text: readFileSync(join(root, path), 'utf8') }))

const QUESTION = 'What should we work on?'

/** Every surface that shows a conversation with nothing in it yet. */
const EMPTY_CONVERSATION_SURFACES = [
  'packages/workspace-ui/src/new-conversation.tsx',
  'packages/workspace-ui/src/conversation-surface.tsx',
  'packages/dev-view/src/chat/chat-start.tsx',
  'packages/dev-view/src/chat/onboarding/index.ts',
  'apps/web/src/components/dev-session-launch.tsx',
]

test("every empty conversation asks Agent view's one question", () => {
  for (const path of EMPTY_CONVERSATION_SURFACES) {
    const source = sources.find((entry) => entry.path === path)
    expect(source, path).toBeDefined()
    expect(source!.text, path).toContain(QUESTION)
  }
})

test('retired new-conversation headings stay gone', () => {
  const retired = [
    /What should we build/,
    /['">]Start a conversation['"<]/,
    /Start a direct conversation with/,
    /No runtime events yet/,
    /Choose a conversation/,
  ]
  const hits = sources.flatMap(({ path, text }) =>
    retired.filter((pattern) => pattern.test(text)).map((pattern) => `${path}: ${pattern}`)
  )
  expect(hits).toEqual([])
})

test('no page is drawn with a bare, unstyled heading', () => {
  // A plain <h1>/<h2>/<h3> with no class or component is a page nobody designed.
  const hits = sources.flatMap(({ path, text }) => (/<h[1-3]>/.test(text) ? [path] : []))
  expect(hits).toEqual([])
})
