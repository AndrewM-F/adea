import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { RoamDocuments } = await import('../../src/roam/documents')
const model = await import('../../src/roam/documents-model')
const { RoamError } = await import('@adea-ai/types/roam/core')
type List = import('@adea-ai/types/roam/documents').RoamDocumentList
type Event = import('@adea-ai/types/roam/documents').RoamDocumentEvent
type Connection = import('../../src/roam/documents-model').RoamDocumentsConnection
type Handlers = {
  onEvent(event: unknown): void
  onEnd?(error?: InstanceType<typeof RoamError>): void
}

let dispose: (() => void) | undefined
beforeEach(() => clearRecordedToasts())
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const LIST: List = {
  documents: [
    { document: 'd1', name: 'Plan', inherited: false, writable: true },
    { document: 'd2', name: 'House rules', inherited: true, writable: true },
  ],
  mayMake: true,
  mayRename: true,
  mayRemove: true,
  inSession: true,
}

/** Roam as the view sees it: what was asked, and the open watches to answer on. */
function roam(answers: Record<string, (input: never) => unknown> = {}) {
  const calls: { op: string; input: any }[] = []
  const watches = new Map<string, Handlers>()
  const stopped: string[] = []
  const connection = {
    call: async (op: string, input: unknown) => {
      calls.push({ op, input })
      return answers[op]?.(input as never) ?? null
    },
    watch: (op: string, _input: unknown, handlers: Handlers) => {
      watches.set(op, handlers)
      return () => stopped.push(op)
    },
  } as unknown as Connection
  return {
    connection,
    calls,
    stopped,
    asked: (op: string) => calls.filter((call) => call.op === op).map(({ input }) => input),
    list: (list: List) => watches.get('documents.list')!.onEvent(list),
    say: (event: Event) => watches.get('documents.open')!.onEvent(event),
    end: (op: string, error?: InstanceType<typeof RoamError>) => watches.get(op)!.onEnd?.(error),
  }
}

const settle = async (ms = 0) => {
  for (let turn = 0; turn < 12; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0))
  if (ms) await new Promise((resolve) => setTimeout(resolve, ms))
}
const text = () => document.body.textContent ?? ''
const button = (name: string) => {
  const found = [...document.querySelectorAll<HTMLElement>('button, [role=menuitem], a')].find(
    (node) => (node.getAttribute('aria-label') ?? node.textContent ?? '').trim() === name
  )
  if (!found) throw new Error(`No button "${name}" in: ${text()}`)
  return found
}
async function show(fake: ReturnType<typeof roam>, list = LIST) {
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(() => <RoamDocuments connection={fake.connection} workspace="w1" />, root)
  await settle()
  fake.list(list)
  await settle()
}
async function open(fake: ReturnType<typeof roam>, markdown: string, writable = true) {
  button('Plan').click()
  for (let turn = 0; turn < 100 && !document.querySelector('[data-roam-document]'); turn += 1)
    await settle(10)
  fake.say({ kind: 'opened', session: 's1', version: 0, markdown, writable })
  await settle()
}

test('lists documents by name and says where one from above comes from', async () => {
  await show(roam())
  const rows = [...document.querySelectorAll('[data-roam-document-row]')]
  expect(rows.map((row) => row.textContent)).toEqual(['House rulesShared from above', 'Plan'])
})

test('says what is wrong instead of an empty list', async () => {
  const fake = roam()
  await show(fake)
  fake.end('documents.list', new RoamError('forbidden'))
  await settle()
  expect(text()).toContain('you are not allowed to')
  expect(text()).not.toContain('No documents yet')
})

test('a new document opens once it is made', async () => {
  const fake = roam({ 'documents.make': () => ({ document: 'd3' }) })
  await show(fake, { ...LIST, documents: [] })
  expect(text()).toContain('No documents yet')
  button('New document').click()
  await settle()
  const input = document.querySelector<HTMLInputElement>('[role=dialog] input')!
  input.value = 'Notes'
  input.dispatchEvent(new window.Event('input', { bubbles: true }) as unknown as globalThis.Event)
  await settle()
  button('Create').click()
  await settle(50)
  expect(fake.asked('documents.make')).toEqual([{ workspace: 'w1', name: 'Notes' }])
  expect(document.querySelector('[data-roam-document]')?.getAttribute('aria-label')).toBe('Notes')
})

test('HTML in a document is shown as text, never run', async () => {
  const fake = roam()
  await show(fake)
  await open(
    fake,
    '# Title\n\n<script>globalThis.ran = 1</script>\n\n<img src=x onerror="globalThis.ran = 1">\n\n[x](javascript:alert(1))'
  )
  const shown = document.querySelector('[data-roam-document-rendered]')!
  expect(shown.querySelector('script, img')).toBeNull()
  expect(shown.querySelector('a[href^="javascript"]')).toBeNull()
  expect(shown.textContent).toContain('<script>globalThis.ran = 1</script>')
  expect((globalThis as { ran?: number }).ran).toBeUndefined()
})

test('someone else’s edit shows at once, in Read and in Edit', async () => {
  const fake = roam()
  await show(fake)
  await open(fake, 'One')
  fake.say({ kind: 'changes', version: 1, changes: [3, [0, ' two']] })
  await settle()
  expect(document.querySelector('[data-roam-document-rendered]')!.textContent).toBe('One two')
  button('Edit').click()
  await settle()
  expect(document.querySelector('.cm-content')!.textContent).toBe('One two')
  fake.say({ kind: 'changes', version: 2, changes: [[0, 'Zero '], 7] })
  fake.say({
    kind: 'cursors',
    version: 2,
    cursors: [{ client: 1, kind: 'person', name: 'Bo', anchor: 5, head: 5 }],
  })
  await settle()
  expect(document.querySelector('.cm-peer-name')!.textContent).toBe('Bo')
  expect(document.querySelector('.cm-content')!.textContent).toContain('Zero ')
})

test('a person who may only read gets no editing and no comments', async () => {
  const fake = roam()
  await show(fake, { ...LIST, mayMake: false, mayRename: false, mayRemove: false })
  await open(fake, 'One', false)
  expect(text()).toContain('View only')
  button('Source').click()
  await settle()
  expect(document.querySelector('.cm-content')!.getAttribute('contenteditable')).toBe('false')
  expect(document.querySelector('[aria-label="Comment to the agent"]')).toBeNull()
})

test('access taken away keeps the text on screen and says so', async () => {
  const fake = roam()
  await show(fake)
  await open(fake, 'Kept text')
  fake.end('documents.open', new RoamError('forbidden'))
  await settle()
  expect(recordedTitles().at(-1)).toContain('no longer shared with you')
  expect(text()).toContain('No longer shared')
  expect(text()).toContain('Kept text')
})

test('comments are sent together, and stay when they are refused', async () => {
  let refuse = true
  const fake = roam({
    'documents.comment': () => {
      if (refuse) throw new RoamError('forbidden', 'workspace_spend_unavailable')
      return null
    },
  })
  await show(fake)
  await open(fake, 'One')
  button('Comment to the agent').click()
  await settle()
  const write = async (said: string) => {
    const area = document.querySelector<HTMLTextAreaElement>('textarea')!
    area.value = said
    area.dispatchEvent(new window.Event('input', { bubbles: true }) as unknown as globalThis.Event)
    await settle()
  }
  await write('Shorter')
  button('Add another').click()
  await settle()
  await write('Friendlier')
  button('Send 2 comments').click()
  await settle()
  expect(recordedTitles().at(-1)).toContain('agent on your own account')
  expect(text()).toContain('Shorter')
  refuse = false
  button('Send 2 comments').click()
  await settle()
  expect(fake.asked('documents.comment').at(-1)).toMatchObject({
    session: 's1',
    version: 0,
    comments: [{ text: 'Shorter' }, { text: 'Friendlier' }],
  })
  expect(document.querySelector('[data-roam-document-comments]')).toBeNull()
})

test('leaving a document closes it in Roam before the watch stops', async () => {
  const fake = roam()
  await show(fake)
  await open(fake, 'One')
  button('All documents').click()
  await settle()
  expect(fake.asked('documents.close')).toEqual([{ session: 's1' }])
  expect(fake.stopped).toEqual(['documents.open'])
})

test('a comment follows its text, and is about the document once the text is gone', () => {
  const draft = { id: 'a', text: 'Why?', quote: 'two', from: 4, to: 7 }
  const moved = model.mapDrafts([draft], { mapPos: (at) => at + 2 })
  expect(moved).toEqual([{ ...draft, from: 6, to: 9 }])
  const gone = model.mapDrafts(moved, { mapPos: () => 6 })
  expect(gone.map(model.toComment)).toEqual([{ text: 'Why?' }])
})

test('a download name is a file name', () => {
  expect(model.downloadName('Q1/Q2: plan')).toBe('Q1-Q2- plan.md')
  expect(model.downloadName('notes.md')).toBe('notes.md')
  expect(model.downloadName(' ')).toBe('Document.md')
})
