import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { RoamReviews } = await import('../../src/roam/reviews')
const { forgetRoamLeft } = await import('../../src/roam/left')
const { parsePatch } = await import('@adea-ai/dev-view/diff-view')
const { hunksOf, placeOf, rangeChoices } = await import('../../src/roam/reviews-model')
const { RoamError } = await import('@adea-ai/types/roam/core')
type Ops = import('@adea-ai/types/roam/reviews').RoamReviewOps
type Comment = import('@adea-ai/types/roam/reviews').RoamReviewComment
type Connection = import('@adea-ai/types/roam/core').RoamConnection<Ops>

const PATCH = `diff --git a/a.txt b/a.txt
--- a/a.txt
+++ b/a.txt
@@ -1,3 +1,3 @@
 one
-two
+TWO
 three
`
const range = { from: 'w', to: 'w' }
const stack = {
  root: '/r',
  backend: 'git',
  branch: 'b',
  base: { name: 'main', revision: 'm' },
  revisions: [
    { revision: 'w', kind: 'working', short: '', title: '', author: '', at: 0 },
    { revision: 'c1', kind: 'commit', short: 'c1', title: 'First', author: 'A', at: 0 },
  ],
  cut: false,
}

let dispose: (() => void) | undefined
let calls: { op: string; input: Record<string, unknown> }[] = []
let comments: Comment[] = []
let emit: (() => void) | undefined
let answers: Record<string, (input: Record<string, unknown>) => unknown> = {}
const roam = {
  call: async (op: string, input: Record<string, unknown>) => {
    calls.push({ op, input })
    return answers[op]?.(input)
  },
  watch: (_op: string, _input: unknown, handlers: { onEvent(event: unknown): void }) => {
    emit = () => handlers.onEvent({ comments: [...comments] })
    emit()
    return () => {}
  },
} as unknown as Connection

beforeEach(() => {
  calls = []
  comments = []
  answers = {
    'reviews.stack': () => ({ kind: 'repository', stack, at: { machine: 'm', folder: '/r' } }),
    'reviews.files': () => ({
      files: [{ path: 'a.txt', status: 'modified', additions: 1, deletions: 1, binary: false }],
      folders: [],
      cut: false,
    }),
    'reviews.patch': () => ({ text: PATCH, cut: false }),
  }
})
afterEach(() => {
  forgetRoamLeft()
  localStorage.clear()
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 10; index += 1) await new Promise((next) => setTimeout(next, 0))
}
const show = async () => {
  dispose = render(() => <RoamReviews roam={roam} session="s" />, document.body)
  await settle()
}
const text = () => document.body.textContent ?? ''
const press = async (name: string) => {
  const found = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (each) => each.getAttribute('aria-label') === name || each.textContent?.trim() === name
  )
  if (!found) throw new Error(`no button ${name}`)
  found.click()
  await settle()
}
const write = async (value: string) => {
  const field = document.querySelector<HTMLTextAreaElement>('textarea[aria-label]')!
  field.value = value
  field.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
}
const comment = (over: Partial<Comment>): Comment => ({
  comment: 'c',
  parent: '',
  anchor: { path: 'a.txt', side: 'new', line: 2, endLine: 2, quote: ['TWO'], range },
  body: 'why?',
  by: 'person',
  authorName: 'Ana',
  mine: true,
  at: 0,
  state: 'draft',
  ...over,
})

test('offers everything, the uncommitted changes and each commit', () => {
  expect(rangeChoices(stack as never).map(({ label, range: at }) => [label, at])).toEqual([
    ['All changes since main', { from: 'c1', to: 'w' }],
    ['Uncommitted changes', { from: 'w', to: 'w' }],
    ['c1 First', { from: 'c1', to: 'c1' }],
  ])
})

test('a comment follows its lines when they move and is outdated when they are gone', () => {
  const rows = parsePatch(hunksOf(PATCH))
  const { anchor } = comment({})
  expect(placeOf(anchor, rows)).toEqual({ side: 'right', line: 2 })
  expect(placeOf({ ...anchor, line: 40, endLine: 40 }, rows)).toEqual({ side: 'right', line: 2 })
  expect(placeOf({ ...anchor, quote: ['else'] }, rows)).toBeUndefined()
  expect(placeOf({ ...anchor, side: 'old', quote: ['two'] }, rows)).toEqual({
    side: 'left',
    line: 2,
  })
})

test('a comment on a line is saved with the line it was made on', async () => {
  await show()
  expect(text()).toContain('TWO')
  await press('Comment on a.txt old line 2')
  await write('keep it')
  await press('Add comment')
  expect(calls.find(({ op }) => op === 'reviews.comment')?.input).toEqual({
    session: 's',
    at: { machine: 'm', folder: '/r' },
    anchor: {
      path: 'a.txt',
      side: 'old',
      line: 2,
      endLine: 2,
      quote: ['two'],
      range: { from: 'c1', to: 'w' },
    },
    body: 'keep it',
  })
  expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label]')).toBeNull()
})

test('a comment that was not saved keeps its text', async () => {
  answers['reviews.comment'] = () => {
    throw new RoamError('unavailable')
  }
  await show()
  await press('Comment on a.txt line 2')
  await write('keep it')
  await press('Add comment')
  expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label]')?.value).toBe('keep it')
})

const field = () => document.querySelector<HTMLTextAreaElement>('textarea[aria-label]')

test('a comment being written stays with its line when the changes are read again', async () => {
  await show()
  await press('Comment on a.txt line 2')
  await write('keep it')
  await press('Refresh')
  expect(field()?.value).toBe('keep it')
  // The agent added a line above, then took the commented one away.
  answers['reviews.patch'] = () => ({
    text: PATCH.replace('@@ -1,3 +1,3 @@', '@@ -1,3 +1,4 @@\n+zero'),
    cut: false,
  })
  await press('Refresh')
  expect(field()?.value).toBe('keep it')
  expect(field()?.getAttribute('aria-label')).toBe('Comment on a.txt line 3')
  answers['reviews.patch'] = () => ({ text: PATCH.replace('+TWO', '+2'), cut: false })
  await press('Refresh')
  expect(field()?.value).toBe('keep it')
  await press('Add comment')
  expect(calls.find(({ op }) => op === 'reviews.comment')?.input).toMatchObject({
    anchor: { side: 'new', line: 2, quote: ['TWO'] },
    body: 'keep it',
  })
  expect(field()).toBeNull()
})

test('a comment names the changes its line was read from, not ones still being read', async () => {
  await show()
  answers['reviews.patch'] = () => new Promise(() => {})
  const choose = document.querySelector<HTMLSelectElement>('select')!
  choose.value = 'c1'
  choose.dispatchEvent(new Event('change', { bubbles: true }))
  await settle()
  await press('Comment on a.txt line 2')
  await write('why?')
  await press('Add comment')
  expect(calls.find(({ op }) => op === 'reviews.comment')?.input.anchor).toMatchObject({
    quote: ['TWO'],
    range: { from: 'c1', to: 'w' },
  })
})

test('a comment far down a long diff shows at its line, not as outdated', async () => {
  const lines = Array.from({ length: 2100 }, (_, index) => `+line ${index + 1}`)
  answers['reviews.patch'] = () => ({
    text: `--- /dev/null\n+++ b/a.txt\n@@ -0,0 +1,2100 @@\n${lines.join('\n')}\n`,
    cut: false,
  })
  await show()
  expect(text()).not.toContain('line 2090')
  const anchor = { path: 'a.txt', side: 'new', line: 2090, endLine: 2090, range } as const
  comments = [
    comment({ state: 'open', anchor: { ...anchor, quote: ['line 2090'] } }),
    comment({ comment: 'r', parent: 'c', body: 'same here' }),
  ]
  emit!()
  await settle()
  expect(text()).toContain('line 2090')
  expect(text()).not.toContain('Outdated')
  expect(text()).toContain('2 comments')
})

test('a reply being written stays while other comments arrive', async () => {
  comments = [comment({ state: 'open' })]
  await show()
  await press('Reply')
  await write('half a')
  comments = [comment({ state: 'open' }), comment({ comment: 'r', parent: 'c', body: 'mine too' })]
  emit!()
  await settle()
  expect(text()).toContain('mine too')
  expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label]')?.value).toBe('half a')
  await press('Cancel')
  await press('Resolve')
  expect(calls.at(-1)).toEqual({
    op: 'reviews.resolve',
    input: { session: 's', comment: 'c', resolved: true },
  })
})

test('sending again after a lost answer uses the same request', async () => {
  comments = [comment({})]
  answers['reviews.send'] = () => {
    throw new RoamError('unavailable')
  }
  await show()
  await press('Send 1 comment')
  answers['reviews.send'] = () => ({ sent: 1 })
  await press('Send 1 comment')
  await press('Send 1 comment')
  const ids = calls.filter(({ op }) => op === 'reviews.send').map(({ input }) => input.requestId)
  expect(ids[0]).toBe(ids[1])
  expect(ids[2]).not.toBe(ids[0])
})

test('a changed Roam is said in words', async () => {
  answers['reviews.stack'] = () => {
    throw new RoamError('unsupported')
  }
  await show()
  expect(text()).toContain("Reviews don't work with this Roam version")
})

test('says when there is nothing to review', async () => {
  answers['reviews.stack'] = () => ({ kind: 'none', at: { machine: 'm', folder: '/x' } })
  await show()
  expect(text()).toContain('Nothing to review')
})

const texts = () => [...document.querySelectorAll('textarea')].map((each) => each.value)

test('a half-written comment and reply are there again after another session was shown', async () => {
  comments = [comment({ comment: 'c1', state: 'open' })]
  await show()
  await press('Comment on a.txt line 3')
  expect(document.activeElement).toBe(field())
  await write('almost done')
  await press('Reply')
  const reply = document.querySelector<HTMLTextAreaElement>('textarea[aria-label^="Reply"]')!
  reply.value = 'me too'
  reply.dispatchEvent(new Event('input', { bubbles: true }))
  dispose?.()
  document.body.innerHTML = ''
  await show()
  expect(texts().toSorted()).toEqual(['almost done', 'me too'])
  expect(document.activeElement).toBe(document.body)
  // A reload forgets what the window held.
  dispose?.()
  document.body.innerHTML = ''
  forgetRoamLeft()
  await show()
  expect(texts().toSorted()).toEqual(['almost done', 'me too'])
  for (const cancel of ['Cancel', 'Cancel']) await press(cancel)
  forgetRoamLeft()
  dispose?.()
  document.body.innerHTML = ''
  await show()
  expect(texts()).toEqual([])
})

const focusOn = (name: string) =>
  document.querySelector<HTMLElement>(`[aria-label="${name}"]`)!.focus()

const inside = () =>
  document.querySelector('[aria-label="Review"]')!.contains(document.activeElement)

test('the keyboard goes back to the line after its comment, and to the next comment', async () => {
  await show()
  await press('Comment on a.txt line 2')
  document.querySelector<HTMLTextAreaElement>('textarea[aria-label]')!.focus()
  await press('Cancel')
  expect(inside()).toBe(true)

  comments = [comment({}), comment({ comment: 'd', body: 'and this?' })]
  emit!()
  await settle()
  answers['reviews.remove'] = () => {
    comments = comments.slice(1)
    emit!()
  }
  focusOn('Remove comment: why?')
  await press('Remove comment: why?')
  expect(text()).not.toContain('why?')
  expect(inside()).toBe(true)
})
