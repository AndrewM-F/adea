// A toast over the Dev view, when the runtime cannot start because its own data cannot be read, or
// because this computer's system keyring cannot be used (Linux). Adea keeps its keys only in the system keyring and never in a file, so
// without one it stops, and says what is missing and how to fix it in plain words.
import { dismissNotice, notifyError } from '@adea-ai/app-ui/lib/notify'
import { createEffect, onCleanup } from 'solid-js'

import type { DevKeyringProblem } from './platform'

type KeyringNoticeCopy = Readonly<{ missing: string; fix: string }>

const KEYRING_NOTICE_KEY = 'keyring-problem'

export const keyringNoticeTitle = 'ADEA needs your system keyring to keep keys on this computer.'

/** What is missing, and the step that fixes it, for each way the keyring can be unusable. */
export const keyringNoticeCopy: Readonly<Record<DevKeyringProblem, KeyringNoticeCopy>> = {
  no_session_bus: {
    missing: 'There is no desktop session for ADEA to reach the keyring through.',
    fix: 'Start ADEA from your desktop session, not over plain SSH or as a background service. On a server, run it under dbus-run-session with a keyring unlocked, then restart ADEA.',
  },
  no_secret_service: {
    missing: 'No keyring program is running.',
    fix: 'Install and start one that provides the Secret Service, such as GNOME Keyring, KeePassXC with Secret Service enabled, or KDE Wallet, then restart ADEA.',
  },
  keyring_locked: {
    missing: 'Your keyring is locked, or it has no default “login” keyring yet.',
    fix: 'Unlock it, or create a default keyring in Passwords and Keys (Seahorse) or your wallet manager, then restart ADEA.',
  },
  keyring_unknown: {
    missing: 'ADEA could not open your system keyring.',
    fix: 'Check that a Secret Service keyring is running and unlocked, then restart ADEA.',
  },
}

type LocalDataProblem = 'corrupt_state' | 'disk_full' | 'unsupported_version'

export const localDataNoticeCopy: Readonly<
  Record<LocalDataProblem, Readonly<{ title: string; description: string }>>
> = {
  corrupt_state: {
    title: 'ADEA could not read its Dev view data.',
    description:
      'A file is damaged, or your disk is full. Nothing was deleted. Free some space or restore ADEA’s data folder from a backup, then restart ADEA.',
  },
  disk_full: {
    title: 'Your disk is full.',
    description: 'Free some space. The Dev view then starts by itself. Nothing was deleted.',
  },
  unsupported_version: {
    title: 'Your Dev view data is from a newer ADEA.',
    description: 'Nothing was changed. Update ADEA to open it.',
  },
}

/**
 * A toast that stays until the keyring or the data is fixed and ADEA restarts, so the Dev view keeps its
 * layout under it. It renders nothing in place.
 */
export function KeyringNotice(props: {
  problem: DevKeyringProblem | LocalDataProblem | undefined
}) {
  createEffect(
    () => props.problem,
    (problem) => {
      if (!problem) return dismissNotice(KEYRING_NOTICE_KEY)
      const data =
        problem in localDataNoticeCopy
          ? localDataNoticeCopy[problem as LocalDataProblem]
          : undefined
      const keyring = data ? undefined : keyringNoticeCopy[problem as DevKeyringProblem]
      notifyError(data?.title ?? keyringNoticeTitle, {
        key: KEYRING_NOTICE_KEY,
        description: data?.description ?? `${keyring!.missing} ${keyring!.fix}`,
        persistent: true,
      })
    }
  )
  onCleanup(() => dismissNotice(KEYRING_NOTICE_KEY))
  return null
}
