// The one dictation button: the shared component over a host's dictation, in the terminal agent
// toolbar (what it hears is typed into the agent's input, never sent) and in the Chat UI composer
// (what it hears joins the draft). The DOM is registered before the components load.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { SourceDictationButton } = await import('../src/dictation')
const { AgentToolbar } = await import('../src/terminal/adea-view')
const { ChatComposer } = await import('../src/chat/chat-composer')

afterAll(() => GlobalRegistrator.unregister())

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

type State = 'idle' | 'starting' | 'listening' | 'stopping'

/** A host dictation the test drives: `hear` sends a partial, `finish` settles the final text. */
function fakeSource(options: { unavailable?: string } = {}) {
  const [state, setState] = createSignal<State>('idle')
  const [partial, setPartial] = createSignal('')
  const [error] = createSignal<string | undefined>(undefined)
  let settle: ((text: string | undefined) => void) | undefined
  let onText: ((text: string, final: boolean) => void) | undefined
  const calls = { start: 0, stop: 0, cancel: 0 }
  const source = {
    state,
    error,
    partial,
    unavailable: () => options.unavailable,
    start(callbacks?: { onText?(text: string, final: boolean): void }) {
      calls.start += 1
      onText = callbacks?.onText
      setState('listening')
      return new Promise<string | undefined>((resolve) => {
        settle = resolve
      })
    },
    async stop() {
      calls.stop += 1
      setState('stopping')
    },
    async cancel() {
      calls.cancel += 1
      setState('idle')
      settle?.(undefined)
    },
  }
  return {
    source,
    calls,
    hear(text: string) {
      setPartial(text)
      onText?.(text, false)
      flush()
    },
    finish(text: string) {
      onText?.(text, true)
      setState('idle')
      settle?.(text)
    },
  }
}

function mount(view: () => unknown): HTMLElement {
  const host = document.createElement('div')
  document.body.append(host)
  disposers.push(render(view as never, host))
  flush()
  return host
}

const settle = async () => {
  for (let i = 0; i < 3; i += 1) {
    await Promise.resolve()
    flush()
  }
}
const micOf = (host: HTMLElement) =>
  host.querySelector<HTMLButtonElement>('[data-slot="dictation"] button')!
const trackOf = (host: HTMLElement) =>
  host.querySelector<HTMLElement>('[data-slot="dictation-meter-track"]')!

describe('SourceDictationButton', () => {
  test('starts, grows into the listening pill, and hands over the trimmed words', async () => {
    const fake = fakeSource()
    const dictated: string[] = []
    const host = mount(() => (
      <SourceDictationButton source={fake.source} onDictated={(text) => dictated.push(text)} />
    ))
    expect(micOf(host).getAttribute('aria-label')).toBe('Dictate')
    expect(trackOf(host).className).toContain('w-0')

    micOf(host).click()
    flush()
    expect(fake.calls.start).toBe(1)
    expect(micOf(host).getAttribute('aria-pressed')).toBe('true')
    expect(trackOf(host).className).toContain('w-7')

    fake.hear('hello')
    expect(host.querySelector('[data-slot="dictation-meter"]')!.hasAttribute('data-hearing')).toBe(
      true
    )

    micOf(host).click()
    expect(fake.calls.stop).toBe(1)
    fake.finish('  hello there  ')
    await settle()
    expect(dictated).toEqual(['hello there'])
    expect(trackOf(host).className).toContain('w-0')
  })

  test('Escape cancels and hands over nothing', async () => {
    const fake = fakeSource()
    const dictated: string[] = []
    const host = mount(() => (
      <SourceDictationButton source={fake.source} onDictated={(text) => dictated.push(text)} />
    ))
    micOf(host).click()
    flush()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await settle()
    expect(fake.calls.cancel).toBe(1)
    expect(dictated).toEqual([])
  })

  test('a host that cannot dictate shows a disabled button', () => {
    const fake = fakeSource({ unavailable: 'Dictation is available in ADEA Desktop' })
    const host = mount(() => <SourceDictationButton source={fake.source} />)
    expect(micOf(host).getAttribute('aria-disabled')).toBe('true')
    micOf(host).click()
    expect(fake.calls.start).toBe(0)
  })
})

describe('terminal agent toolbar', () => {
  test('types what it hears into the agent input without pressing Enter', async () => {
    const fake = fakeSource()
    const inserted: string[] = []
    const composed: string[] = []
    const host = mount(() => (
      <AgentToolbar
        onCompose={(text) => composed.push(text)}
        onInterrupt={() => {}}
        onInsert={(text) => inserted.push(text)}
        tools={{ dictation: () => fake.source }}
      />
    ))
    const mic = micOf(host)
    // An outlined icon-sm control, like the toolbar's other icon chips.
    expect(mic.className).toContain('size-control-sm')
    expect(mic.className).toContain('border')
    mic.click()
    flush()
    expect(trackOf(host).className).toContain('w-7')
    fake.finish('git status')
    await settle()
    expect(inserted).toEqual(['git status'])
    expect(inserted.some((text) => /[\r\n]/.test(text))).toBe(false)
    expect(composed).toEqual([])
  })

  test('has no microphone without a host dictation', () => {
    const host = mount(() => (
      <AgentToolbar onCompose={() => {}} onInterrupt={() => {}} onInsert={() => {}} />
    ))
    expect(host.querySelector('[data-slot="dictation"]')).toBeNull()
  })
})

describe('Chat UI composer', () => {
  const conversation = {
    runtimeSessionId: 'session-a',
    scope: { accountId: 'account-a', workspaceId: 'workspace-a', runtimeNodeId: 'node-a' },
    projectId: 'project-a',
    repoId: 'repo-a',
    worktreeId: 'worktree-a',
    title: 'A conversation',
    status: 'active',
    archived: false,
    projection: 'chat',
    generation: 1,
    version: 1,
    draft: 'Please',
    draftBlocks: [],
    events: [],
    retention: { maxEvents: 1_000, complete: true },
  }

  test('puts what it hears at the end of the draft, unsent', async () => {
    const fake = fakeSource()
    const sent: string[] = []
    const host = mount(() => (
      <ChatComposer
        conversation={conversation as never}
        createPasteBlockId={() => 'block'}
        onSend={(text) => {
          sent.push(text)
        }}
        dictation={() => fake.source}
      />
    ))
    const mic = micOf(host)
    expect(mic.className).toContain('size-control-sm')
    mic.click()
    flush()
    fake.finish('run the tests')
    await settle()
    expect(host.querySelector('textarea')!.value).toBe('Please run the tests')
    expect(sent).toEqual([])
  })

  test('has no microphone without a host dictation', () => {
    const host = mount(() => (
      <ChatComposer conversation={conversation as never} createPasteBlockId={() => 'block'} />
    ))
    expect(host.querySelector('[data-slot="dictation"]')).toBeNull()
  })
})
