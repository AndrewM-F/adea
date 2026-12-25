import { notifyError, notifyWarning } from '@adea-ai/app-ui/lib/notify'
import type { CompletionSound } from '@adea-ai/types/notification-preferences'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { SettingsRow } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@adea-ai/ui/components/ui/select'
import { Play } from '@lucide/solid'
import { createSignal, onSettled, Show } from 'solid-js'

import type { CompletionSoundService } from './platform'

type SoundOption = Readonly<{ value: CompletionSound; label: string }>

export const completionSoundOptions: readonly SoundOption[] = Object.freeze([
  { value: 'off', label: 'Off' },
  { value: 'chime', label: 'Chime' },
  { value: 'bell', label: 'Bell' },
  { value: 'pop', label: 'Pop' },
  { value: 'custom', label: 'Custom' },
])

/**
 * Settings › Notifications › Completion sound: the chime for a turn that finished while ADEA was in
 * the background or on another session. Picking a clip plays it once; Custom asks for a file the
 * first time and keeps the shell's copy after that.
 */
export function CompletionSoundSetting(props: {
  value: CompletionSound
  onChange: (sound: CompletionSound) => void
  service?: CompletionSoundService
}) {
  const [customName, setCustomName] = createSignal<string | null>(null)
  const [choosing, setChoosing] = createSignal(false)

  onSettled(() => {
    void props.service
      ?.status()
      .then((status) => setCustomName(status.customName))
      .catch(() => undefined)
  })

  const preview = (sound: CompletionSound) =>
    void props.service
      ?.preview(sound)
      .then((result) => {
        if (!result.played)
          notifyWarning('Could not play the completion sound.', { key: 'completion-sound' })
      })
      .catch(() =>
        notifyWarning('Could not play the completion sound.', { key: 'completion-sound' })
      )

  async function chooseFile(): Promise<boolean> {
    const service = props.service
    if (!service) return false
    setChoosing(true)
    try {
      const result = await service.chooseCustom()
      if (result.chosen) {
        setCustomName(result.customName)
        return true
      }
      if (result.reason === 'unsupported_format')
        notifyWarning('Choose a WAV, MP3, M4A, AIFF, OGG or FLAC file.', {
          key: 'completion-sound',
        })
      else if (result.reason === 'dialog_open')
        notifyWarning('Another file dialog is open. Close it and try again.', {
          key: 'completion-sound',
        })
      else if (result.reason === 'player_unavailable')
        notifyWarning('No audio player is available for this format.', { key: 'completion-sound' })
      else if (result.reason === 'too_large')
        notifyWarning('Choose a clip under 5 MB.', { key: 'completion-sound' })
      return false
    } catch {
      notifyError('Could not add the sound.', { key: 'completion-sound' })
      return false
    } finally {
      setChoosing(false)
    }
  }

  async function select(sound: CompletionSound): Promise<void> {
    if (sound === props.value) return
    if (sound === 'custom' && customName() === null && !(await chooseFile())) return
    props.onChange(sound)
    preview(sound)
  }

  return (
    <SettingsRow
      label="Completion sound"
      {...(props.value === 'custom' && customName() ? { description: customName()! } : {})}
    >
      <div class="flex flex-wrap items-center justify-end gap-2">
        <Show when={props.service && props.value === 'custom'}>
          <Button
            type="button"
            variant="outline"
            size="sm"
            // Not `disabled`: it still has keyboard focus when the file window closes.
            aria-disabled={choosing() ? 'true' : undefined}
            onClick={() => {
              if (!choosing()) void chooseFile()
            }}
          >
            Choose file
          </Button>
        </Show>
        <Show when={props.service && props.value !== 'off'}>
          <ActionButton
            type="button"
            variant="ghost"
            size="icon-sm"
            tooltip="Play"
            aria-label="Play completion sound"
            onClick={() => preview(props.value)}
          >
            <Play aria-hidden="true" />
          </ActionButton>
        </Show>
        <Select<SoundOption>
          options={[...completionSoundOptions]}
          value={completionSoundOptions.find((option) => option.value === props.value)}
          onChange={(option) => {
            if (option) void select(option.value)
          }}
          optionValue="value"
          optionTextValue="label"
          itemComponent={(item) => (
            <SelectItem item={item.item}>{item.item.rawValue.label}</SelectItem>
          )}
        >
          <SelectTrigger class="w-auto min-w-32" aria-label="Completion sound">
            <SelectValue />
          </SelectTrigger>
          <SelectContent />
        </Select>
      </div>
    </SettingsRow>
  )
}
