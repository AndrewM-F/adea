// Shown across the Dev view when the runtime cannot start because this computer's system keyring
// cannot be used (Linux). Adea keeps its keys only in the system keyring and never in a file, so
// without one it stops, and says what is missing and how to fix it in plain words.
import { Alert, AlertDescription, AlertTitle } from '@adea-ai/ui/components/ui/alert'
import { Show } from 'solid-js'

import type { DevKeyringProblem } from './platform'

type KeyringNoticeCopy = Readonly<{ missing: string; fix: string }>

export const keyringNoticeTitle = 'Adea needs your system keyring to keep keys on this computer.'

/** What is missing, and the step that fixes it, for each way the keyring can be unusable. */
export const keyringNoticeCopy: Readonly<Record<DevKeyringProblem, KeyringNoticeCopy>> = {
  no_session_bus: {
    missing: 'There is no desktop session for Adea to reach the keyring through.',
    fix: 'Start Adea from your desktop session, not over plain SSH or as a background service. On a server, run it under dbus-run-session with a keyring unlocked, then restart Adea.',
  },
  no_secret_service: {
    missing: 'No keyring program is running.',
    fix: 'Install and start one that provides the Secret Service, such as GNOME Keyring, KeePassXC with Secret Service enabled, or KDE Wallet, then restart Adea.',
  },
  keyring_locked: {
    missing: 'Your keyring is locked, or it has no default “login” keyring yet.',
    fix: 'Unlock it, or create a default keyring in Passwords and Keys (Seahorse) or your wallet manager, then restart Adea.',
  },
  keyring_unknown: {
    missing: 'Adea could not open your system keyring.',
    fix: 'Check that a Secret Service keyring is running and unlocked, then restart Adea.',
  },
}

export function KeyringNotice(props: { problem: DevKeyringProblem | undefined }) {
  return (
    <Show when={props.problem} keyed>
      {(problem) => (
        <div class="dev-keyring-notice p-3">
          <Alert role="alert" data-keyring-problem={problem}>
            <AlertTitle>{keyringNoticeTitle}</AlertTitle>
            <AlertDescription>
              {keyringNoticeCopy[problem].missing} {keyringNoticeCopy[problem].fix}
            </AlertDescription>
          </Alert>
        </div>
      )}
    </Show>
  )
}
