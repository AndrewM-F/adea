import { createSignal, onCleanup, Show } from 'solid-js'
import { Button } from '@adea-ai/ui/components/ui/button'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import {
  SettingsRow,
  SettingsSection as SettingsGroup,
} from '@adea-ai/ui/components/composites/settings'

import type { DesktopAccountDeletion } from '../lib/desktop-account-deletion'
import { keepFocus } from '../lib/form-focus'
import { createAnswerFocus } from '../lib/pending-focus'

const OPEN_FAILED = 'ADEA could not open your browser. Nothing was changed.'
const STILL_EXISTS = 'Not deleted yet. Finish in your browser.'
const STALE = 'Account changed. Nothing was deleted.'
const UNREACHABLE = 'Couldn’t reach your account. Try again.'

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
  // Opening the page and Cancel each take the pressed button away; focus goes to the next step.
  const nextStep = createAnswerFocus(phase)
  const [notice, setNotice] = createSignal('')
  createNoticeToast(notice, { key: 'desktop-account-deletion' })
  let mounted = true
  onCleanup(() => (mounted = false))

  async function open() {
    if (pending()) return
    const restoreFocus = keepFocus()
    setPending(true)
    setNotice('')
    try {
      await props.deletion.open()
      if (mounted) setPhase('waiting')
    } catch {
      if (mounted) setNotice(OPEN_FAILED)
    } finally {
      if (mounted) {
        setPending(false)
        restoreFocus()
      }
    }
  }

  async function check() {
    if (pending()) return
    const restoreFocus = keepFocus()
    setPending(true)
    setNotice('')
    try {
      const result = await props.deletion.check()
      if (!mounted || result === 'signed_out') return
      setNotice(result === 'exists' ? STILL_EXISTS : result === 'stale' ? STALE : UNREACHABLE)
    } catch {
      if (mounted) setNotice(UNREACHABLE)
    } finally {
      if (mounted) {
        setPending(false)
        restoreFocus()
      }
    }
  }

  return (
    <SettingsGroup title="Delete account">
      <Show
        when={phase() === 'waiting'}
        fallback={
          <SettingsRow
            label="Delete this account"
            description="Confirm in your browser. This computer keeps its data."
          >
            <Button
              ref={nextStep}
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
          description="Confirm in your browser, then check here."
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
            <Button
              ref={nextStep}
              type="button"
              disabled={props.busy || pending()}
              onClick={() => void check()}
            >
              <Show when={pending()}>
                <Spinner size="inline" label={false} />
              </Show>
              Check account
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
    </SettingsGroup>
  )
}
