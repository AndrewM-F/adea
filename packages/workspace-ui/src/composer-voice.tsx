/*
 * The microphone and voice mode of a message field, shared by every composer of Agent view: what is
 * dictated goes into the draft, and in voice mode each spoken message is sent and its reply read
 * aloud. The host brings the draft, how a message is sent and how its reply is awaited.
 */
import {
  createVoiceConversation,
  VoiceConversationButton,
  VoiceConversationStatus,
  type VoiceClient,
  type VoiceConversation,
} from '@adea-ai/app-framework/voice'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { SourceDictationButton } from '@adea-ai/dev-view/dictation'
import { createEffect, createMemo, onCleanup, Show, untrack, type Accessor } from 'solid-js'

import { mergeTranscription } from './transcription'
import { useViewActive } from './view-active'
import { createVoiceDictation, type VoiceDictation } from './voice-dictation'
import { createVoiceModeFence } from './voice-mode-fence'

/** The reply to a spoken message, to be read aloud; undefined when none comes or `signal` aborts. */
export type VoiceReply = (signal: AbortSignal, transcript: string) => Promise<string | undefined>

export type DraftDictation = Readonly<{
  source: Accessor<VoiceDictation>
  onText: (text: string, final: boolean) => void
  onFinal: (text: string) => void
  /** The draft is on its way: what is said after this belongs to no draft. */
  sent: () => void
}>

/**
 * Dictation writes into the draft as it hears: each partial replaces the previous one after the
 * draft as it stood when dictation started, and the final text settles it there, editable. A
 * dictation that ends without text (cancelled, nothing heard) puts the draft back.
 */
export function createDraftDictation(options: {
  voice: () => VoiceClient | undefined
  /** Names the draft's conversation. */
  target: () => string
  draft: () => string
  onDraftChange: (draft: string) => void
  /** The dictated text is in the draft and nobody typed meanwhile. */
  onSettled: () => void
  /** Sends the draft, for people who chose to send after dictating. */
  onSubmit: () => void
}): DraftDictation {
  let disposed = false
  onCleanup(() => {
    disposed = true
  })
  let base = ''
  let shown: string | undefined
  let finished = false
  // One dictation belongs to one conversation: opening another cancels it, and what it heard so far
  // stays in the draft it was spoken into.
  const source = createMemo(() => {
    void options.target()
    onCleanup(() => {
      shown = undefined
      finished = false
    })
    return createVoiceDictation(options.voice())
  })
  /** Lets go of the microphone and keeps what was heard in the draft. */
  const end = () => {
    if (source().state() === 'idle') return
    shown = undefined
    void source().cancel()
  }
  const show = (text: string) => {
    shown = mergeTranscription(base, text)
    options.onDraftChange(shown)
  }
  const untouched = () => options.draft() === (shown ?? base)
  createEffect(
    () => source().state(),
    (state, previous) => {
      if (state !== 'idle' && (previous === undefined || previous === 'idle')) {
        base = options.draft()
        shown = undefined
        finished = false
      } else if (state === 'idle' && previous !== undefined && previous !== 'idle') {
        // Cancelled or failed: the partial text goes and the draft as it was comes back.
        if (!finished && shown !== undefined && untouched()) options.onDraftChange(base)
        else if (finished && untouched()) options.onSettled()
        shown = undefined
      }
    }
  )
  // A kept view stays mounted while another is on screen. Nothing there shows that the microphone is
  // open, and what is said there is not meant for this conversation.
  const viewActive = useViewActive()
  createEffect(viewActive, (active) => {
    if (!active) untrack(end)
  })
  // A failure is a toast; the composer's status line keeps only "Listening…".
  createNoticeToast(() => source().error(), {
    key: `composer-dictation-error:${untrack(options.target)}`,
  })
  return {
    source,
    onText: (text, final) => {
      // Once sent, a final text already on its way has nothing left to settle.
      if (disposed || finished) return
      if (final) finished = true
      // Typing during dictation wins: the person's edits are never overwritten.
      if (!untouched()) return
      if (text.trim()) show(text)
      else if (final) options.onDraftChange(base)
    },
    // Opted in (Settings › Voice › Send after dictating): the message goes once the text is in, as
    // long as it added words and the draft still reads as the dictated text.
    onFinal: (text) => {
      const merged = mergeTranscription(base, text)
      if (merged === base) return
      const target = options.target()
      void Promise.resolve().then(() => {
        if (!disposed && options.target() === target && options.draft() === merged)
          options.onSubmit()
      })
    },
    sent: () => {
      if (!finished) end()
    },
  }
}

export type ComposerVoiceMode = Readonly<{
  conversation: Accessor<VoiceConversation | undefined>
  /** Voice mode is on, whatever it is doing. */
  on: () => boolean
}>

/**
 * Voice mode: the final transcript goes as the message, and the Agent's reply is read aloud.
 * Talking over the reply stops it; the reply watch ends with the turn's signal. One conversation
 * belongs to one reply source and one target: when either changes, the old one is disposed (its
 * microphone, speech and pending answer end) and its turn can neither send nor read a reply here.
 * The fence makes a Stop or Escape final even while the permission prompt or the registration
 * is still pending: nothing that completes for an ended opening starts listening.
 */
export function createComposerVoiceMode(options: {
  /** The client the host lets voice mode use. */
  voice: () => VoiceClient | undefined
  target: () => string
  /** Without it the composer has no voice mode. */
  reply: () => VoiceReply | undefined
  /** Settles once the message being sent there is answered; a spoken one waits for it. */
  sending: (target: string) => Promise<void> | undefined
  /** Sends `transcript` on its own; resolves whether it was sent. */
  send: (transcript: string, target: string) => Promise<boolean>
}): ComposerVoiceMode {
  const fence = createVoiceModeFence()
  onCleanup(fence.end)
  const client = createMemo(() => {
    const voice = options.voice()
    return fence.client(voice?.platform === 'desktop' ? voice : undefined)
  })
  const conversation = createMemo(() => {
    const reply = options.reply()
    if (!reply) return undefined
    const target = options.target()
    let ended = false
    onCleanup(() => {
      ended = true
      fence.end()
    })
    return fence.conversation(
      createVoiceConversation(client(), {
        respond: async (transcript, signal) => {
          if (ended || signal.aborted) return undefined
          const watch = new AbortController()
          const stopWatching = () => watch.abort()
          signal.addEventListener('abort', stopWatching, { once: true })
          await options.sending(target)
          if (ended || signal.aborted) return undefined
          // Watch before sending, so a fast reply is not missed.
          const replied = reply(watch.signal, transcript)
          try {
            if (!(await options.send(transcript, target)) || ended || signal.aborted)
              return undefined
            const text = await replied
            return ended || signal.aborted ? undefined : text
          } finally {
            signal.removeEventListener('abort', stopWatching)
            watch.abort()
          }
        },
      })
    )
  })
  const on = () => (conversation()?.state() ?? 'off') !== 'off'
  const viewActive = useViewActive()
  createEffect(viewActive, (active) => {
    if (active) return
    untrack(() => {
      if (on()) void conversation()?.stop()
    })
  })
  return { conversation, on }
}

/** What the microphone does now, for the composer's status line. */
export function ComposerVoiceStatus(props: {
  dictation: DraftDictation
  voiceMode: ComposerVoiceMode
  /** A message is on its way. */
  quiet: boolean
}) {
  return (
    <Show
      when={
        props.voiceMode.conversation() &&
        (props.voiceMode.on() || props.voiceMode.conversation()?.error())
          ? props.voiceMode.conversation()
          : undefined
      }
      keyed
      fallback={
        <Show
          when={
            !props.dictation.source().error() &&
            !props.quiet &&
            props.dictation.source().state() === 'listening'
          }
        >
          <p class="text-muted-foreground px-2 text-xs">Listening…</p>
        </Show>
      }
    >
      {(current) => <VoiceConversationStatus conversation={current} />}
    </Show>
  )
}

/** The microphone, and voice mode where the conversation has it. */
export function ComposerVoiceButtons(props: {
  dictation: DraftDictation
  voiceMode: ComposerVoiceMode
  disabled?: boolean
  sending: boolean
}) {
  return (
    <>
      <Show when={props.dictation.source()} keyed>
        {(current) => (
          <SourceDictationButton
            source={current}
            disabled={props.disabled || props.sending || props.voiceMode.on()}
            onText={(text, final) => {
              if (current === props.dictation.source()) props.dictation.onText(text, final)
            }}
            onFinal={(text) => {
              if (current === props.dictation.source()) props.dictation.onFinal(text)
            }}
          />
        )}
      </Show>
      <Show when={props.voiceMode.conversation()} keyed>
        {(current) => (
          <VoiceConversationButton
            conversation={current}
            disabled={props.disabled || props.dictation.source().state() !== 'idle'}
          />
        )}
      </Show>
    </>
  )
}
