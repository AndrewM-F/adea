import type { VoiceClient } from '@adea-ai/app-framework/voice'
import { SourceDictationButton } from '@adea-ai/dev-view/dictation'

import { createVoiceDictation } from './voice-dictation'

/**
 * The microphone on the Tasks composers ("Add a task…", "Reply to task"): the same dictation
 * button as the Agent composer, adding what was said to the end of the draft once it is heard.
 */
export function TaskDictationButton(props: {
  voice: VoiceClient
  draft: string
  onDraft: (text: string) => void
  disabled?: boolean
}) {
  const source = createVoiceDictation(props.voice)
  return (
    <SourceDictationButton
      source={source}
      size="icon-xs"
      tooltipSide="top"
      disabled={props.disabled}
      onDictated={(text) =>
        props.onDraft(props.draft.trim() ? `${props.draft.trimEnd()} ${text}` : text)
      }
    />
  )
}
