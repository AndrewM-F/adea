// What the app says when this computer's system keyring cannot be used (Linux): the Dev view's notice
// and the Agent view's error read the same words.
import type { DevKeyringProblem } from './platform'

type KeyringNoticeCopy = Readonly<{ missing: string; fix: string }>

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

/** The words for the problem the shell names, or undefined for anything else it may say. */
export function keyringProblemText(problem: unknown): string | undefined {
  if (typeof problem !== 'string' || !Object.hasOwn(keyringNoticeCopy, problem)) return undefined
  const { missing, fix } = keyringNoticeCopy[problem as DevKeyringProblem]
  return `${missing} ${fix}`
}
