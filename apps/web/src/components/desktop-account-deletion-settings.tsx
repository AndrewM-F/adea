import { createSignal, onCleanup, Show } from 'solid-js'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  SettingsRow,
  SettingsSection as SettingsGroup,
} from '@adea-ai/ui/components/composites/settings'

import type { DesktopAccountDeletion } from '../lib/desktop-account-deletion'

const OPEN_FAILED = 'Adea could not open your browser. Nothing was changed.'
const STILL_EXISTS =
  'This account still exists. Finish on the page in your browser, then check again.'
const STALE = 'This app changed accounts while checking. Nothing was changed.'
const UNREACHABLE =
  'Adea could not reach your account right now. Check your connection and try again.'

/**
 * Settings › Account › Delete account in the desktop app. The password check and the refusal to
 * orphan shared or team workspaces live on the hosted page this opens; the desktop only learns the
 * outcome. Once the cloud no longer resolves this app's session the app signs out and its owner
 * shows the notice: this group unmounts with the signed-in workspace.
 */
export function DesktopAccountDeletionSettings(props: {
  busy: boolean
  deletion: DesktopAccountDeletion
}) {
  const [phase, setPhase] = createSignal<'idle' | 'waiting'>('idle')
  const [pending, setPending] = createSignal(false)
  const [notice, setNotice] = createSignal('')
  let mounted = true
  onCleanup(() => (mounted = false))

  async function open() {
    if (pending()) return
    setPending(true)
    setNotice('')
    try {
      await props.deletion.open()
      if (mounted) setPhase('waiting')
    } catch {
      if (mounted) setNotice(OPEN_FAILED)
    } finally {
      if (mounted) setPending(false)
    }
  }

  async function check() {
    if (pending()) return
    setPending(true)
    setNotice('')
    try {
      const result = await props.deletion.check()
      if (!mounted || result === 'signed_out') return
      setNotice(result === 'exists' ? STILL_EXISTS : result === 'stale' ? STALE : UNREACHABLE)
    } catch {
      if (mounted) setNotice(UNREACHABLE)
    } finally {
      if (mounted) setPending(false)
    }
  }

  return (
    <SettingsGroup title="Delete account">
      <Show
        when={phase() === 'waiting'}
        fallback={
          <SettingsRow
            label="Delete this account"
            description="Opens Adea in your browser to confirm with your password. Adea refuses while the account owns a team workspace or shares its personal one. This computer keeps its data, and this app keeps working without an account."
          >
            <Button
              type="button"
              variant="destructive"
              disabled={props.busy || pending()}
              onClick={() => void open()}
            >
              Delete account…
            </Button>
          </SettingsRow>
        }
      >
        <SettingsRow
          label="Finish in your browser"
          description="Confirm on the page that opened, then check here. Once the account is gone, this app signs out and keeps your work on this computer."
        >
          <div class="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={props.busy || pending()}
              onClick={() => void open()}
            >
              Open page again
            </Button>
            <Button type="button" disabled={props.busy || pending()} onClick={() => void check()}>
              {pending() ? 'Checking…' : 'Check account'}
            </Button>
            <Button
              type="button"
              variant="ghost"
              disabled={pending()}
              onClick={() => {
                setNotice('')
                setPhase('idle')
              }}
            >
              Cancel
            </Button>
          </div>
        </SettingsRow>
      </Show>
      <p
        class="text-muted-foreground text-sm"
        role="status"
        aria-live="polite"
        data-desktop-account-deletion-notice
      >
        {notice()}
      </p>
    </SettingsGroup>
  )
}
