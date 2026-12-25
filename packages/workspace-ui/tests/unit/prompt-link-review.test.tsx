// Opening a prompt link (adea#398) only fills a draft after the person chooses, keeps a draft they
// already have unless they replace it, and resolves a reference only to their own projects.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { recordedToasts, clearRecordedToasts } = await import('./toast-recorder')

const { createSignal } = await import('solid-js')
const { render } = await import('@solidjs/web')
const { PromptLinkReview, promptLinkDraft } = await import('../../src/prompt-link-review')
const { decodePromptLinkPayload, encodePromptLink, parsePromptLinkRef } =
  await import('@adea-ai/types/prompt-link')

let dispose: (() => void) | undefined
afterEach(() => {
  clearRecordedToasts()
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const buttonNamed = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent?.trim() === name
  )

const mount = (props: Parameters<typeof PromptLinkReview>[0]) => {
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(() => <PromptLinkReview {...props} />, root)
}

const opened = (link: Parameters<typeof encodePromptLink>[0]) =>
  decodePromptLinkPayload(encodePromptLink(link).payload!)

test('shows the prompt and fills the draft only when the person opens it', async () => {
  const drafts: string[] = []
  let closed = 0
  mount({
    result: opened({ prompt: 'Summarize the open review threads.' }),
    existingDraft: '',
    onUseDraft: (text) => drafts.push(text),
    onClose: () => (closed += 1),
  })
  await settle()
  const text = document.body.textContent ?? ''
  expect(text).toContain('Summarize the open review threads.')
  expect(text).toContain('Nothing is sent, cloned or run')
  expect(drafts).toEqual([])
  buttonNamed('Open as draft')!.click()
  expect(drafts).toEqual(['Summarize the open review threads.'])
  expect(closed).toBe(1)
})

test('a credential-shaped prompt warns without opening or sending a draft', async () => {
  const drafts: string[] = []
  const prompt = 'sk-' + 'x'.repeat(24)
  mount({
    result: { ok: true, link: { prompt } },
    existingDraft: '',
    onUseDraft: (text) => drafts.push(text),
    onClose: () => undefined,
  })
  await settle()
  expect(recordedToasts).toContainEqual({
    tone: 'warning',
    title: 'This prompt looks like it holds a token or key. Check it before you send it anywhere.',
  })
  expect(recordedToasts.some((entry) => entry.title.includes(prompt))).toBe(false)
  expect(drafts).toEqual([])
})

test('an existing draft is kept unless the person replaces or extends it', async () => {
  const drafts: string[] = []
  mount({
    result: opened({ prompt: 'New prompt' }),
    existingDraft: 'My unsent thoughts',
    onUseDraft: (text) => drafts.push(text),
    onClose: () => undefined,
  })
  await settle()
  buttonNamed('Open as draft')!.click()
  await settle()
  expect(document.body.textContent).toContain('You already have a draft')
  expect(drafts).toEqual([])
  buttonNamed('Add below mine')!.click()
  expect(drafts).toEqual(['My unsent thoughts\n\nNew prompt'])
  expect(promptLinkDraft('mine', 'link', 'replace')).toBe('link')
})

test('a malformed link opens nothing', async () => {
  const drafts: string[] = []
  mount({
    result: decodePromptLinkPayload('not-a-payload'),
    existingDraft: 'keep',
    onUseDraft: (text) => drafts.push(text),
    onClose: () => undefined,
  })
  await settle()
  expect(document.body.textContent).toContain('Nothing was opened or changed.')
  expect(buttonNamed('Open as draft')).toBeUndefined()
  expect(drafts).toEqual([])
})

test('a merge request resolves to the project bound to that exact repository', async () => {
  const ref = parsePromptLinkRef('https://gitlab.com/adea-ai/ade/adea/-/merge_requests/9')!
  mount({
    result: opened({ prompt: 'Review it', ref, harness: 'codex' }),
    existingDraft: '',
    loadProjects: async () => [
      {
        projectId: 'p1',
        name: 'adea',
        provider: 'gitlab',
        host: 'gitlab.com',
        ownerPath: 'adea-ai/ade/adea',
      },
      {
        projectId: 'p2',
        name: 'fork',
        provider: 'gitlab',
        host: 'gitlab.com',
        ownerPath: 'me/adea',
      },
    ],
    onUseDraft: () => undefined,
    onClose: () => undefined,
  })
  await settle()
  await settle()
  const text = document.body.textContent ?? ''
  expect(text).toContain('adea-ai/ade/adea!9')
  expect(text).toContain('Project adea')
  expect(text).not.toContain('fork')
  expect(text).toContain('The link asks for Codex')
})

const about = (prompt: string, path: string) =>
  opened({ prompt, ref: parsePromptLinkRef(`https://gitlab.com/${path}`)! })

test('a link opened over another one is reviewed on its own', async () => {
  const [result, setResult] = createSignal(about('First', 'team/one'))
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <PromptLinkReview
        result={result()}
        existingDraft="mine"
        loadProjects={async () => [
          {
            projectId: 'p2',
            name: 'Second project',
            provider: 'gitlab',
            host: 'gitlab.com',
            ownerPath: 'team/two',
          },
        ]}
        onUseDraft={() => undefined}
        onClose={() => undefined}
      />
    ),
    root
  )
  await settle()
  await settle()
  expect(document.body.textContent).toContain('No project here holds team/one')
  buttonNamed('Open as draft')!.click()
  await settle()
  expect(document.body.textContent).toContain('You already have a draft')
  setResult(() => about('Second', 'team/two'))
  await settle()
  await settle()
  expect(buttonNamed('Open as draft')).toBeDefined()
  expect(document.body.textContent).toContain('Project Second project')
})

test('a repository nobody bound asks for setup instead of cloning', async () => {
  const ref = parsePromptLinkRef('https://github.com/owner/repo/pull/3')!
  mount({
    result: opened({ prompt: 'Review it', ref }),
    existingDraft: '',
    loadProjects: async () => [],
    onUseDraft: () => undefined,
    onClose: () => undefined,
  })
  await settle()
  await settle()
  expect(document.body.textContent).toContain('ADEA never clones from a link.')
})

test('a named session opens only through the window’s own authorization', async () => {
  const sessions: string[] = []
  mount({
    result: opened({ prompt: 'Continue', session: 'ses_1' }),
    existingDraft: '',
    onOpenSession: (id) => sessions.push(id),
    onUseDraft: () => undefined,
    onClose: () => undefined,
  })
  await settle()
  expect(document.body.textContent).toContain('It opens only if you can already see it.')
  buttonNamed('Open session')!.click()
  expect(sessions).toEqual(['ses_1'])
})

test('a window without a composer hands the link to the desktop app instead', async () => {
  let handed = 0
  mount({
    result: opened({ prompt: 'Review it' }),
    existingDraft: '',
    onOpenInDesktop: () => (handed += 1),
    onClose: () => undefined,
  })
  await settle()
  expect(buttonNamed('Open as draft')).toBeUndefined()
  buttonNamed('Open in ADEA')!.click()
  expect(handed).toBe(1)
})
