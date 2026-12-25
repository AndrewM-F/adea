// Permissions page model + a11y contract (issue #471): status mapping, action
// affordances, degradation copy, grouping, and screen-reader announcements are
// pure functions, so the accessibility evidence — labels, announcement text,
// keyboard-reachable affordance ordering, honest unavailable states — is
// assertable without a DOM (the Dev View a11y bar).
import { describe, expect, test } from 'bun:test'

import {
  PERMISSION_GROUPS,
  PERMISSION_ROWS,
  PROBE_SUPPORTED_PERMISSIONS,
  actionsFor,
  groupPermissions,
  notificationRowAfterTest,
  notificationTestOutcome,
  presentPermission,
  rowMeta,
  snapshotCoversAllRows,
  snapshotSummary,
  stateChangeAnnouncement,
} from '../src/permissions/model'
import { createUnavailableMacPermissionsService } from '../src/permissions/service'
import {
  macPermissionIds,
  type MacPermissionId,
  type MacPermissionReport,
} from '@adea-ai/types/desktop-permissions'

function report(
  id: MacPermissionId,
  state: MacPermissionReport['state'],
  unavailableReason?: 'capability_unavailable' | 'unsupported_platform'
): MacPermissionReport {
  return {
    id,
    state,
    ...(unavailableReason ? { unavailableReason } : {}),
    probedAt: '2026-01-01T00:00:00.000Z',
  }
}

const snapshotWith = (
  reports: MacPermissionReport[],
  hostPlatform: 'macos' | 'other' | 'unknown' = 'macos'
) => ({
  hostPlatform,
  permissions: reports,
  probedAt: '2026-01-01T00:00:00.000Z',
})

const fullSnapshot = () =>
  snapshotWith([
    report('accessibility', 'denied'),
    report('screen_recording', 'unavailable', 'capability_unavailable'),
    report('notifications', 'granted'),
    report('automation_apple_events', 'not_determined'),
    report('microphone', 'unavailable', 'capability_unavailable'),
  ])

describe('permissions page model', () => {
  test('every shipped-feature permission has one row with a recorded reason and consequence', () => {
    expect(PERMISSION_ROWS.map((row) => row.id)).toEqual([...macPermissionIds])
    for (const row of PERMISSION_ROWS) {
      expect(row.purpose.length).toBeGreaterThan(10)
      expect(row.consequence.length).toBeGreaterThan(10)
      expect(rowMeta(row.id).title).toBe(row.title)
    }
  })

  test('maps each probed state to its tone, label, and plain-language hint', () => {
    expect(presentPermission(report('accessibility', 'granted'))).toEqual({
      tone: 'ready',
      label: 'Granted',
      hint: '',
    })
    const denied = presentPermission(report('accessibility', 'denied'))
    expect(denied.tone).toBe('blocked')
    expect(denied.label).toBe('Denied')
    expect(denied.hint).toContain(rowMeta('accessibility').consequence)

    const notDetermined = presentPermission(report('automation_apple_events', 'not_determined'))
    expect(notDetermined.tone).toBe('attention')
    expect(notDetermined.label).toBe('Not requested')

    const unprobed = presentPermission(
      report('screen_recording', 'unavailable', 'capability_unavailable')
    )
    expect(unprobed.tone).toBe('unknown')
    expect(unprobed.label).toBe('Cannot check')
    expect(unprobed.hint).toContain('Check this in System Settings')

    expect(
      presentPermission(report('microphone', 'unavailable', 'unsupported_platform')).hint
    ).toContain('not macOS')
  })

  test('the probe-support matrix matches the shell lane exactly', () => {
    // The page may only offer Request where the shell's fixed-argv registry
    // really probes; both sides pin this set (see shell-permissions.test.ts).
    // The microphone is asked in-process (AVFoundation), so its Request is real too.
    expect(PROBE_SUPPORTED_PERMISSIONS).toEqual([
      'accessibility',
      'automation_apple_events',
      'microphone',
    ])
  })

  test('says why a note-carrying row is not simply granted, with the matching repair', () => {
    const noted = (
      id: MacPermissionId,
      state: MacPermissionReport['state'],
      note: NonNullable<MacPermissionReport['note']>
    ): MacPermissionReport => ({ ...report(id, state), note })

    // Granted in System Settings, but the running app still has the old answer.
    const relaunch = noted('screen_recording', 'denied', 'relaunch_required')
    expect(presentPermission(relaunch)).toMatchObject({
      tone: 'attention',
      label: 'Relaunch to apply',
    })
    expect(actionsFor(relaunch, 'macos')).toEqual([{ kind: 'relaunch', label: 'Relaunch' }])

    // A plain screen-recording denial still offers the relaunch macOS needs after a grant.
    expect(actionsFor(report('screen_recording', 'denied'), 'macos')).toEqual([
      { kind: 'open-settings', label: 'Open System Settings' },
      { kind: 'relaunch', label: 'Relaunch' },
    ])
    expect(presentPermission(report('screen_recording', 'denied')).hint).toContain('relaunch')

    // A managed restriction cannot be changed by the person: no action at all.
    const restricted = noted('microphone', 'denied', 'restricted')
    expect(presentPermission(restricted).label).toBe('Restricted')
    expect(actionsFor(restricted, 'macos')).toEqual([])

    // Never asked: Request shows the macOS prompt from the app itself.
    expect(actionsFor(report('microphone', 'not_determined'), 'macos')).toEqual([
      { kind: 'request', label: 'Request' },
      { kind: 'open-settings', label: 'Open System Settings' },
    ])
    expect(presentPermission(noted('microphone', 'granted', 'no_input_device')).hint).toBe(
      'No microphone is connected.'
    )
    expect(presentPermission(report('microphone', 'denied')).hint).toContain('System Settings')
  })

  test('offers Request only for unanswered probe-supported permissions; denial repairs via Settings', () => {
    expect(actionsFor(report('accessibility', 'granted'), 'macos')).toEqual([])
    expect(actionsFor(report('accessibility', 'not_determined'), 'macos')).toEqual([
      { kind: 'request', label: 'Request' },
      { kind: 'open-settings', label: 'Open System Settings' },
    ])
    // Screen recording has no probe in this lane: Request would be a lie.
    expect(actionsFor(report('screen_recording', 'not_determined'), 'macos')).toEqual([
      { kind: 'open-settings', label: 'Open System Settings' },
    ])
    // macOS ignores re-prompts once denied: the repair path is the pane.
    expect(actionsFor(report('accessibility', 'denied'), 'macos')).toEqual([
      { kind: 'open-settings', label: 'Open System Settings' },
    ])
    expect(
      actionsFor(report('microphone', 'unavailable', 'capability_unavailable'), 'macos')
    ).toEqual([{ kind: 'open-settings', label: 'Open System Settings' }])
  })

  test('notifications offer Send test, which is how macOS is asked and how a grant is proved', () => {
    const sendTest = { kind: 'send-test', label: 'Send test' }
    const settings = { kind: 'open-settings', label: 'Open System Settings' }
    expect(actionsFor(report('notifications', 'granted'), 'macos')).toEqual([sendTest])
    expect(actionsFor(report('notifications', 'not_determined'), 'macos')).toEqual([sendTest])
    expect(actionsFor(report('notifications', 'denied'), 'macos')).toEqual([settings, sendTest])
    expect(
      actionsFor(report('notifications', 'unavailable', 'capability_unavailable'), 'macos')
    ).toEqual([settings, sendTest])
    expect(actionsFor(report('notifications', 'not_determined'), 'other')).toEqual([])
    // Not requested is never left bare: the hint says how to ask.
    expect(presentPermission(report('notifications', 'not_determined')).hint).toBe(
      'Send a test to have macOS ask.'
    )
    expect(notificationTestOutcome({ sent: true })).toEqual({
      ok: true,
      text: 'Test sent. Check that it appeared.',
    })
    expect(notificationTestOutcome({ sent: false, reason: 'not_allowed' }).ok).toBe(false)
    expect(notificationTestOutcome({ sent: false, reason: 'denied' }).text).toContain('off')
    expect(notificationTestOutcome('failed').text).toBe('Could not send the test.')
    expect(notificationTestOutcome({ sent: false, reason: 'no_notifier' }).text).toBe(
      'Not sent: notify-send is not installed.'
    )
    expect(notificationTestOutcome({ sent: false, reason: 'no_service' }).text).toBe(
      'Not sent: no notification service is running.'
    )
  })

  test('offers no Request or Open System Settings off macOS or with no shell connected', () => {
    const rows = [
      report('accessibility', 'not_determined'),
      report('accessibility', 'denied'),
      report('screen_recording', 'unavailable', 'capability_unavailable'),
      report('microphone', 'unavailable', 'unsupported_platform'),
    ]
    for (const hostPlatform of ['other', 'unknown'] as const)
      for (const row of rows) expect(actionsFor(row, hostPlatform)).toEqual([])
    // Nor does an unchecked row send the person to a System Settings that is not there.
    const unchecked = report('screen_recording', 'unavailable', 'capability_unavailable')
    expect(presentPermission(unchecked, 'macos').hint).toContain('System Settings')
    expect(presentPermission(unchecked, 'other').hint).not.toContain('System Settings')
    expect(presentPermission(unchecked, 'unknown').hint).not.toContain('System Settings')
  })

  test('groups all five rows into the two UX-contract sections, in order', () => {
    const groups = groupPermissions(fullSnapshot())
    expect(groups.map((group) => group.id)).toEqual(PERMISSION_GROUPS.map((group) => group.id))
    expect(groups[0]?.heading).toBe('System control')
    expect(groups[1]?.heading).toBe('System interactions')
    expect(groups.flatMap((group) => group.rows.map((row) => row.meta.id))).toEqual([
      'accessibility',
      'screen_recording',
      'automation_apple_events',
      'notifications',
      'microphone',
    ])
  })

  test('announces exactly the state changes, in screen-reader wording', () => {
    const before = report('accessibility', 'denied')
    const granted = report('accessibility', 'granted')
    // First paint stays quiet: the initial chips are read as static content,
    // and only a change after a re-check earns a live-region utterance.
    expect(stateChangeAnnouncement(undefined, granted)).toBeUndefined()
    expect(stateChangeAnnouncement(before, granted)).toBe('Accessibility permission is now granted')
    expect(stateChangeAnnouncement(before, before)).toBeUndefined()
    expect(
      stateChangeAnnouncement(
        report('screen_recording', 'unavailable', 'capability_unavailable'),
        report('screen_recording', 'unavailable', 'capability_unavailable')
      )
    ).toBeUndefined()
    expect(stateChangeAnnouncement(before, report('accessibility', 'not_determined'))).toBe(
      'Accessibility permission is now not requested'
    )
  })

  test('summarizes the snapshot honestly, including what cannot be checked', () => {
    const allGrantedButOne = snapshotWith([
      report('accessibility', 'granted'),
      report('screen_recording', 'unavailable', 'capability_unavailable'),
      report('notifications', 'granted'),
      report('automation_apple_events', 'granted'),
      report('microphone', 'granted'),
    ])
    expect(snapshotSummary(allGrantedButOne)).toBe('All set.')
    expect(snapshotSummary(fullSnapshot())).toBe('2 permissions need your attention.')
    expect(snapshotSummary(snapshotWith([report('accessibility', 'denied')]))).toBe(
      '1 permission needs your attention.'
    )
    expect(snapshotSummary(snapshotWith([], 'other'))).toContain('not macOS')
    expect(snapshotSummary(snapshotWith([], 'unknown'))).toContain('Open ADEA Desktop')
  })

  test('well-formed snapshots carry every row exactly once', () => {
    expect(snapshotCoversAllRows(fullSnapshot())).toBe(true)
    expect(snapshotCoversAllRows(snapshotWith([report('accessibility', 'granted')]))).toBe(false)
    expect(
      snapshotCoversAllRows(
        snapshotWith([
          report('accessibility', 'granted'),
          report('accessibility', 'granted'),
          report('screen_recording', 'unavailable', 'capability_unavailable'),
          report('notifications', 'granted'),
          report('automation_apple_events', 'granted'),
          report('microphone', 'unavailable', 'capability_unavailable'),
        ])
      )
    ).toBe(false)
  })
})

describe('unavailable permissions service', () => {
  test('reports typed capability_unavailable for every row and never opens Settings', async () => {
    const service = createUnavailableMacPermissionsService()
    const snapshot = await service.snapshot()
    expect(snapshot.hostPlatform).toBe('unknown')
    expect(snapshotCoversAllRows(snapshot)).toBe(true)
    expect(
      snapshot.permissions.every(
        (entry) =>
          entry.state === 'unavailable' && entry.unavailableReason === 'capability_unavailable'
      )
    ).toBe(true)
    await service.openSettings('accessibility').then(
      () => expect.unreachable(),
      (error: unknown) => expect(String(error)).toContain('cannot be opened from this lane')
    )
  })
})

// Mac check of !885: after Send test the row said "macOS has not allowed ADEA yet" beside a
// "Not requested" badge: the probe right after the test still read the state from before it.
const notifications = (state: MacPermissionReport['state']) => report('notifications', state)

describe('the notifications row after Send test', () => {
  const notAllowed = { sent: false, reason: 'not_allowed' } as const
  test('badge and line say the same thing whatever the probe still reads', () => {
    const asked = notificationRowAfterTest(notifications('not_determined'), notAllowed)
    expect(asked.label).toBe('Not allowed')
    expect(asked.hint).toBe('Not shown: macOS has not allowed ADEA yet.')
    expect(asked.askedSettings).toBe(true)
    const off = notificationRowAfterTest(notifications('not_determined'), {
      sent: false,
      reason: 'denied',
    })
    expect([off.label, off.tone]).toEqual(['Denied', 'blocked'])
    const denied = notificationRowAfterTest(notifications('denied'), notAllowed)
    expect([denied.label, denied.hint]).toEqual([
      'Denied',
      'Not shown: macOS has not allowed ADEA yet.',
    ])
    // Shown, so allowed, even before the probe says so.
    const shown = notificationRowAfterTest(notifications('not_determined'), { sent: true })
    expect([shown.label, shown.tone, shown.hint]).toEqual([
      'Granted',
      'ready',
      'Test sent. Check that it appeared.',
    ])
  })
  test('a grant read after a refused test wins, and no test leaves the probe alone', () => {
    const granted = notificationRowAfterTest(notifications('granted'), notAllowed)
    expect([granted.label, granted.hint, granted.askedSettings]).toEqual(['Granted', '', false])
    const untested = notificationRowAfterTest(notifications('not_determined'), undefined)
    expect(untested.label).toBe('Not requested')
    expect(untested.hint).toBe('Send a test to have macOS ask.')
    const failed = notificationRowAfterTest(notifications('not_determined'), 'failed')
    expect([failed.label, failed.hint]).toEqual(['Not requested', 'Could not send the test.'])
    // A missing notifier is no permission answer: the badge stays the probe's.
    const missing = notificationRowAfterTest(notifications('not_determined'), {
      sent: false,
      reason: 'no_notifier',
    })
    expect([missing.label, missing.hint, missing.askedSettings]).toEqual([
      'Not requested',
      'Not sent: notify-send is not installed.',
      false,
    ])
  })
})
