// The Linux keyring's own error text, read into the four problems a person can act on. The texts
// are what libsecret / gnome-keyring / dbus really say (each was captured from a real session in
// vault-secret-service.test.ts); the text itself never leaves the classifier.
import { describe, expect, test } from 'bun:test'

import { classifyKeyringFailure } from '../shell/src/dev-runtime/vault'

describe('classifyKeyringFailure', () => {
  test.each([
    ['Cannot autolaunch D-Bus without X11 $DISPLAY', 'no_session_bus'],
    ['Could not connect: No such file or directory', 'no_session_bus'],
    [
      'The name org.freedesktop.secrets was not provided by any .service files',
      'no_secret_service',
    ],
    ['org.freedesktop.DBus.Error.ServiceUnknown', 'no_secret_service'],
    ['Cannot create an item in a locked collection', 'keyring_locked'],
    ['Object does not exist at path “/org/freedesktop/secrets/collection/login”', 'keyring_locked'],
    ['The user dismissed the prompt', 'keyring_locked'],
    ['something else entirely', 'keyring_unknown'],
  ] as const)('%s → %s', (text, problem) => {
    expect(classifyKeyringFailure(new Error(text))).toBe(problem)
  })

  test('anything that is not an error is unknown', () => {
    expect(classifyKeyringFailure(undefined)).toBe('keyring_unknown')
    expect(classifyKeyringFailure('Could not connect')).toBe('keyring_unknown')
  })
})
