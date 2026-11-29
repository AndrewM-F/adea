import { SettingsRow } from '@adea-ai/ui/components/composites/settings'
import { Avatar, AvatarImage } from '@adea-ai/ui/components/ui/avatar'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Input } from '@adea-ai/ui/components/ui/input'
import { UserRound } from '@lucide/solid'
import { createSignal, onCleanup, Show } from 'solid-js'

import {
  localProfile,
  PROFILE_NAME_MAX_LENGTH,
  profilePhotoFromFile,
  updateLocalProfile,
} from './local-profile'

/**
 * Settings › Account: a profile photo (shown on the side rail) and an optional
 * username. Both stay on this device.
 */
export function ProfileSettings(props: { readPhoto?: (file: Blob) => Promise<string> }) {
  const [fileInput, setFileInput] = createSignal<HTMLInputElement>()
  const [photoFailed, setPhotoFailed] = createSignal(false)
  const [nameDraft, setNameDraft] = createSignal<string>()

  // Only the latest choice may land: a newer pick, Remove or closing Settings makes a decode still
  // in flight stale, so it neither saves nor reports.
  let photoRequest = 0
  onCleanup(() => photoRequest++)
  const choosePhoto = async (file: File | undefined) => {
    if (!file) return
    const request = ++photoRequest
    setPhotoFailed(false)
    try {
      const photo = await (props.readPhoto ?? profilePhotoFromFile)(file)
      if (request === photoRequest) setPhotoFailed(!updateLocalProfile({ photo }))
    } catch {
      if (request === photoRequest) setPhotoFailed(true)
    }
  }
  const removePhoto = () => {
    photoRequest++
    setPhotoFailed(false)
    updateLocalProfile({ photo: '' })
  }
  const commitName = () => {
    const draft = nameDraft()
    if (draft === undefined) return
    setNameDraft(undefined)
    updateLocalProfile({ name: draft })
  }

  return (
    <>
      <SettingsRow label="Photo">
        <div class="flex items-center gap-2" data-slot="profile-photo-setting">
          <Show when={photoFailed()}>
            <span role="alert" class="text-xs text-destructive">
              Couldn’t use that image
            </span>
          </Show>
          <Avatar size="md" aria-hidden="true">
            <Show when={localProfile().photo} keyed>
              {(photo) => <AvatarImage src={photo} data-testid="profile-photo-preview" />}
            </Show>
            <span class="flex size-full items-center justify-center bg-muted text-muted-foreground [&_svg]:size-4">
              <UserRound />
            </span>
          </Avatar>
          <Input
            ref={setFileInput}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            // `w-px` beats the Input's own `w-full`, so the hidden picker cannot widen the scroll area.
            class="sr-only w-px"
            tabindex={-1}
            aria-label="Profile photo file"
            onChange={(event) => {
              const input = event.currentTarget
              void choosePhoto(input.files?.[0]).finally(() => (input.value = ''))
            }}
          />
          <Button type="button" variant="outline" onClick={() => fileInput()?.click()}>
            {localProfile().photo ? 'Change' : 'Upload'}
          </Button>
          <Show when={localProfile().photo}>
            <Button type="button" variant="ghost" onClick={removePhoto}>
              Remove
            </Button>
          </Show>
        </div>
      </SettingsRow>
      <SettingsRow label="Username">
        <Input
          class="w-48"
          aria-label="Username"
          placeholder="Optional"
          maxlength={PROFILE_NAME_MAX_LENGTH}
          value={nameDraft() ?? localProfile().name}
          onInput={(event) => setNameDraft(event.currentTarget.value)}
          onBlur={commitName}
          onKeyDown={(event) => {
            if (event.key === 'Enter') commitName()
          }}
        />
      </SettingsRow>
    </>
  )
}
