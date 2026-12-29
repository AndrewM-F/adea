import { SettingsRow } from '@adea-ai/ui/components/composites/settings'
import { Avatar, AvatarImage } from '@adea-ai/ui/components/ui/avatar'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Input } from '@adea-ai/ui/components/ui/input'
import { UserRound } from '@lucide/solid'
import { createSignal, onCleanup, onSettled, Show } from 'solid-js'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'

import {
  accountPhoto,
  accountProfileAvailable,
  accountProfileName,
  removeAccountPhoto,
  retryAccountProfile,
  saveAccountPhoto,
  saveAccountProfileName,
} from './account-profile'
import {
  normalizeProfileName,
  PROFILE_NAME_MAX_LENGTH,
  profilePhotoFromFile,
} from './local-profile'

/**
 * Settings › Account: the account's photo (shown on the side rail and in the account menu on every
 * machine it signs in on) and the person's name, which starts as the one from sign-up and is used
 * everywhere the app names them. Saved to the account; signed out, or in a guest workspace, the rows
 * are not shown and no photo or name is.
 */
export function ProfileSettings(props: { readPhoto?: (file: Blob) => Promise<string> }) {
  const [fileInput, setFileInput] = createSignal<HTMLInputElement>()
  const [photoFailed, setPhotoFailed] = createSignal(false)
  const [nameFailed, setNameFailed] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  const [nameDraft, setNameDraft] = createSignal<string>()
  onSettled(() => void retryAccountProfile())
  createNoticeToast(() => photoFailed() && 'Couldn’t use that image', {
    key: 'profile-photo-error',
  })
  createNoticeToast(() => nameFailed() && 'Couldn’t save your name', {
    key: 'profile-name-error',
  })

  // Only the latest choice may land: a newer pick, Remove or closing Settings makes a decode or
  // upload still in flight stale, so it neither saves nor reports.
  let photoRequest = 0
  onCleanup(() => photoRequest++)
  const settlePhoto = async (request: number, work: () => Promise<void>) => {
    setPhotoFailed(false)
    setBusy(true)
    try {
      await work()
    } catch {
      if (request === photoRequest) setPhotoFailed(true)
    } finally {
      if (request === photoRequest) setBusy(false)
    }
  }
  const choosePhoto = (file: File | undefined) => {
    if (!file) return Promise.resolve()
    const request = ++photoRequest
    return settlePhoto(request, async () => {
      const photo = await (props.readPhoto ?? profilePhotoFromFile)(file)
      if (request === photoRequest) await saveAccountPhoto(photo)
    })
  }
  const removePhoto = () => {
    const request = ++photoRequest
    void settlePhoto(request, removeAccountPhoto)
  }
  const commitName = async () => {
    const draft = nameDraft()
    if (draft === undefined) return
    setNameDraft(undefined)
    setNameFailed(false)
    if (normalizeProfileName(draft) === accountProfileName()) return
    try {
      await saveAccountProfileName(draft)
    } catch {
      setNameFailed(true)
      // What was typed stays in the field to try again, unless newer text is there.
      setNameDraft((current) => current ?? draft)
    }
  }

  return (
    <Show when={accountProfileAvailable()}>
      <SettingsRow label="Photo">
        <div class="flex items-center gap-2" data-slot="profile-photo-setting">
          <Avatar size="md" aria-hidden="true">
            <Show when={accountPhoto()} keyed>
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
          <Button
            type="button"
            variant="outline"
            disabled={busy()}
            onClick={() => fileInput()?.click()}
          >
            {accountPhoto() ? 'Change' : 'Upload'}
          </Button>
          <Show when={accountPhoto()}>
            <Button type="button" variant="ghost" disabled={busy()} onClick={removePhoto}>
              Remove
            </Button>
          </Show>
        </div>
      </SettingsRow>
      <SettingsRow label="Name">
        <Input
          class="w-48"
          aria-label="Name"
          placeholder="Your name"
          maxlength={PROFILE_NAME_MAX_LENGTH}
          value={nameDraft() ?? accountProfileName()}
          onInput={(event) => setNameDraft(event.currentTarget.value)}
          onBlur={() => void commitName()}
          onKeyDown={(event) => {
            if (event.key === 'Enter') void commitName()
          }}
        />
      </SettingsRow>
    </Show>
  )
}
