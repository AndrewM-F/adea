// Dictation that sends itself: the preference, the Settings row, and what the composer does with a
// transcript under it. The DOM is registered before the modules load, as the other component
// tests do.
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { MessageComposer } = await import('../../src/message-composer')
const { DictationAutoSendSetting } = await import('../../src/dictation-auto-send-setting')
const { dictationAutoSend, setDictationAutoSend, subscribeDictationAutoSend } =
  await import('../../src/dictation-auto-send')
type ComposerSubmission = import('../../src/message-composer').ComposerSubmission
type TranscriptionProvider = import('../../src/platform').TranscriptionProvider

let dispose: (() => void) | undefined
beforeEach(() => setDictationAutoSend(false))
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  localStorage.clear()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const dictateButton = () =>
  [...document.querySelectorAll('button')].find(
    (candidate) => candidate.getAttribute('aria-label') === 'Start dictation'
  )!

/** A provider whose one session finishes with `text`. */
function provider(text: string): TranscriptionProvider {
  return {
    id: 'fake',
    label: 'Fake dictation',
    requestPermission: async () => 'granted',
    start: async () => ({
      completion: Promise.resolve({ text }),
      cancel: () => undefined,
    }),
  } as unknown as TranscriptionProvider
}

function mount(
  transcription: TranscriptionProvider,
  submissions: ComposerSubmission[],
  options: { draft?: string; disabled?: boolean } = {}
) {
  const root = document.createElement('div')
  document.body.append(root)
  let draftNow = ''
  dispose = render(() => {
    const [draft, setDraft] = createSignal(options.draft ?? '')
    return (
      <MessageComposer
        agents={[]}
        artifacts={[]}
        channelId="channel-1"
        disabled={options.disabled ?? false}
        draft={(draftNow = draft())}
        onDraftChange={(value: string) => {
          setDraft(value)
          draftNow = value
        }}
        onSubmit={async (submission: ComposerSubmission) => {
          submissions.push(submission)
        }}
        transcription={transcription}
      />
    )
  }, root)
  return {
    draft: () => document.querySelector<HTMLTextAreaElement>('textarea')?.value ?? draftNow,
  }
}

describe('the preference', () => {
  test('is off by default, kept on the device, and announced', () => {
    expect(dictationAutoSend()).toBe(false)
    let calls = 0
    const stop = subscribeDictationAutoSend(() => (calls += 1))
    setDictationAutoSend(true)
    flush()
    expect(dictationAutoSend()).toBe(true)
    expect(localStorage.getItem('adea:dictation-auto-send:v1')).toBe('on')
    setDictationAutoSend(false)
    flush()
    expect(localStorage.getItem('adea:dictation-auto-send:v1')).toBeNull()
    expect(calls).toBe(2)
    stop()
  })

  test('the Settings row switches it', () => {
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(() => <DictationAutoSendSetting />, host)
    const toggle = host.querySelector<HTMLInputElement>('input[aria-label="Send after dictating"]')!
    expect(toggle.checked).toBe(false)
    toggle.click()
    flush()
    expect(dictationAutoSend()).toBe(true)
    toggle.click()
    flush()
    expect(dictationAutoSend()).toBe(false)
  })
})

describe('a dictated message', () => {
  test('stays in the draft by default, to be read and edited', async () => {
    const submissions: ComposerSubmission[] = []
    const composer = mount(provider('hello there'), submissions)
    dictateButton().click()
    flush()
    await settle()
    await settle()
    expect(submissions).toHaveLength(0)
    expect(composer.draft()).toBe('hello there')
  })

  test('sends itself once the transcript is in when the person chose that', async () => {
    setDictationAutoSend(true)
    flush()
    const submissions: ComposerSubmission[] = []
    const composer = mount(provider('hello there'), submissions, { draft: 'Quick note:' })
    dictateButton().click()
    flush()
    await settle()
    await settle()
    expect(submissions).toHaveLength(1)
    expect(submissions[0]!.bodyText).toBe('Quick note: hello there')
    // The draft was cleared by the send, as for a typed message.
    expect(composer.draft()).toBe('')
  })

  test('an empty transcript sends nothing, even with the choice on', async () => {
    setDictationAutoSend(true)
    flush()
    const submissions: ComposerSubmission[] = []
    mount(provider('   '), submissions, { draft: 'Unsent draft' })
    dictateButton().click()
    flush()
    await settle()
    await settle()
    expect(submissions).toHaveLength(0)
  })
})
