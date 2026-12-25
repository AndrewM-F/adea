/*
 * The one microphone button every ADEA surface dictates with (Agent composer, terminal toolbar,
 * Chat UI composer): the design system's `DictationButton`, driven by a host's dictation. The
 * host lends a `DictationSource` (the framework's `createDictation` has this shape); this file
 * only maps it onto the button's state, level and callbacks.
 */
import {
  createHeardLevel,
  DictationButton,
} from '@adea-ai/ui/components/composites/dictation-button'
import { type JSX } from '@solidjs/web'
import { createEffect, createMemo, onCleanup } from 'solid-js'

export type DictationSourceState = 'idle' | 'starting' | 'listening' | 'stopping'

/** One surface's dictation, as the host's voice client drives it. */
export type DictationSource = Readonly<{
  state: () => DictationSourceState
  /** A short message for the last failure; cleared when a dictation starts. */
  error: () => string | undefined
  /** The latest partial, then the final text; drives the listening meter. */
  partial?: () => string
  /** Why dictation cannot run here, for the disabled button's tooltip. */
  unavailable?: () => string | undefined
  /** Asks for the microphone when needed, then dictates. Resolves with the final text, if any. */
  start(callbacks?: {
    onText?(text: string, final: boolean): void
    onFinal?(text: string): void
  }): Promise<string | undefined>
  /** Finishes listening and keeps what was said. */
  stop(): Promise<void>
  /** Stops listening and drops the text. */
  cancel(): Promise<void>
}>

export type SourceDictationButtonProps = {
  source: DictationSource
  /** Every partial and the final text, for a surface that writes as it hears. */
  onText?: (text: string, final: boolean) => void
  /** The final text, when the person chose to send after dictating. */
  onFinal?: (text: string) => void
  /**
   * The final text, trimmed, once a dictation that heard words ends. While the button is disabled
   * (the field is sending or not ready) the words wait and arrive when it is enabled again.
   */
  onDictated?: (text: string) => void
  /**
   * What the words are for (a conversation or session id), when the surface outlives it. A new
   * target cancels the running dictation: words spoken for one conversation never reach another.
   */
  target?: string
  disabled?: boolean
  size?: 'icon-sm' | 'icon-xs'
  variant?: 'ghost' | 'outline'
  tooltipSide?: 'top' | 'right' | 'bottom' | 'left'
  /** The chord that toggles dictation, when the surface has one. */
  shortcut?: readonly string[]
  ariaKeyShortcuts?: string
}

export function SourceDictationButton(props: SourceDictationButtonProps): JSX.Element {
  const level = createHeardLevel(() => props.source.partial?.() ?? '')
  // Bumped when a dictation is dropped, so a final text already on its way is dropped with it.
  let run = 0
  let waiting: string | undefined
  const drop = () => {
    run += 1
    waiting = undefined
    if (props.source.state() !== 'idle') void props.source.cancel()
  }
  // A memo: a host that re-reads the same conversation, as an answer streams in, changes nothing.
  const target = createMemo(() => props.target)
  createEffect(target, drop, { defer: true })
  createEffect(
    () => Boolean(props.disabled),
    (disabled) => {
      if (disabled || waiting === undefined) return
      const heard = waiting
      waiting = undefined
      props.onDictated?.(heard)
    }
  )
  // The source can outlive its button (a toolbar chip taken off): nothing listens unseen.
  onCleanup(() => {
    run += 1
    const source = props.source
    if (source.state() !== 'idle') queueMicrotask(() => void source.cancel())
  })
  const toggle = () => {
    const source = props.source
    const state = source.state()
    if (state === 'listening') return void source.stop()
    if (state !== 'idle') return
    const mine = ++run
    void source
      .start({
        onText: (text, final) => {
          if (mine === run) props.onText?.(text, final)
        },
        onFinal: (text) => {
          if (mine === run) props.onFinal?.(text)
        },
      })
      .then((text) => {
        const heard = text?.trim()
        if (!heard || mine !== run) return
        if (props.disabled) waiting = waiting ? `${waiting} ${heard}` : heard
        else props.onDictated?.(heard)
      })
  }
  return (
    <DictationButton
      state={props.source.state()}
      level={level()}
      onToggle={toggle}
      onCancel={drop}
      disabled={props.disabled}
      unavailableReason={props.source.unavailable?.()}
      error={props.source.error()}
      size={props.size}
      variant={props.variant}
      tooltipSide={props.tooltipSide}
      shortcut={props.shortcut}
      ariaKeyShortcuts={props.ariaKeyShortcuts}
    />
  )
}
