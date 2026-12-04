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
  /** The final text, trimmed, once a dictation that heard words ends. */
  onDictated?: (text: string) => void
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
  const toggle = () => {
    const source = props.source
    const state = source.state()
    if (state === 'listening') return void source.stop()
    if (state !== 'idle') return
    void source
      .start({
        onText: (text, final) => props.onText?.(text, final),
        onFinal: (text) => props.onFinal?.(text),
      })
      .then((text) => {
        const heard = text?.trim()
        if (heard) props.onDictated?.(heard)
      })
  }
  return (
    <DictationButton
      state={props.source.state()}
      level={level()}
      onToggle={toggle}
      onCancel={() => void props.source.cancel()}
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
