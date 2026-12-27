import { expect, test } from 'bun:test'

import { keyringNoticeCopy, keyringNoticeTitle, keyringProblemText } from '../src/keyring-copy'
import { localDataNoticeCopy } from '../src/keyring-notice'

test('each way the keyring can be unusable names what is missing and how to fix it', () => {
  expect(Object.keys(keyringNoticeCopy).toSorted()).toEqual([
    'keyring_locked',
    'keyring_unknown',
    'no_secret_service',
    'no_session_bus',
  ])
  for (const copy of Object.values(keyringNoticeCopy)) {
    expect(copy.missing.length).toBeGreaterThan(10)
    // Every fix ends by telling the person to start Adea again, and is not a raw error.
    expect(copy.fix).toMatch(/restart ADEA\.$/)
    expect(`${copy.missing} ${copy.fix}`).not.toMatch(/org\.freedesktop|DBUS_|libsecret/i)
  }
  expect(keyringNoticeTitle).toMatch(/keyring/)
  expect(keyringProblemText('no_secret_service')).toMatch(
    /^No keyring program is running\. Install/
  )
  for (const other of [undefined, null, 'toString', 'elsewhere'])
    expect(keyringProblemText(other)).toBeUndefined()
})

test('data the runtime cannot read says it was kept and what to do', () => {
  expect(localDataNoticeCopy.corrupt_state.description).toMatch(/Nothing was deleted/)
  expect(localDataNoticeCopy.corrupt_state.description).toMatch(/restart ADEA\.$/)
  // ADEA starts the Dev view itself once there is room: nothing to restart.
  expect(localDataNoticeCopy.disk_full.description).toMatch(/starts by itself/)
  expect(localDataNoticeCopy.unsupported_version.description).toMatch(/Update ADEA/)
})
