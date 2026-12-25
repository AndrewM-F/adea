// What a click on a system notice opens: by delivery time on macOS (nothing reports it yet), by
// `notify-send --action` on Linux, and nowhere on Windows. The OS is mocked; nothing is posted.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { HostCommandOutcome } from '../shell/src/desktop-permissions'
import {
  createDesktopNotices,
  createNoticeOpens,
  noticeTarget,
  type NoticeTarget,
} from '../shell/src/notifications/desktop-notices'
import type { NativeNotificationRequest } from '../shell/src/notifications/harness-run-notifications'
import { createNotificationPermission } from '../shell/src/notifications/notification-permission'

const session = (id: string): NoticeTarget => ({
  kind: 'session',
  runtimeSessionId: id,
  scopeKey: 'runtime:1',
})
const REQUEST = { title: 'ADEA', body: 'A conversation needs your input.' }

function notices(platform: NodeJS.Platform, outcome: Partial<HostCommandOutcome> = {}) {
  const posted: unknown[][] = []
  const argvs: (readonly string[])[] = []
  const opened: (NoticeTarget | undefined)[] = []
  const clock = { at: 1_000_000 }
  const shown = createDesktopNotices({
    platform,
    api: {
      showNotification: (...args: [NativeNotificationRequest, NoticeTarget?]) => posted.push(args),
    },
    run: async (argv) => {
      argvs.push(argv)
      return {
        exitCode: 0,
        stdout: '',
        stderr: '',
        timedOut: false,
        spawnFailed: false,
        ...outcome,
      }
    },
    open: (target) => opened.push(target),
    now: () => clock.at,
  })
  return { shown, posted, argvs, opened, clock }
}

describe('a click on macOS, once the shell hears it', () => {
  test('opens the notice delivered at that time, however much later it is clicked', () => {
    const mac = notices('darwin')
    mac.shown.showNotification(REQUEST, session('a'))
    mac.clock.at += 60_000
    mac.shown.showNotification(REQUEST, session('b'))
    mac.clock.at += 3_600_000
    mac.shown.clicked(1_000_120)
    mac.shown.clicked(1_060_120)
    expect(mac.opened).toEqual([session('a'), session('b')])
    // The place never reaches the OS.
    expect(mac.posted).toEqual([[REQUEST], [REQUEST]])
  })

  test('opens nothing it cannot tell: two places at once, or a notice of an earlier run', () => {
    const mac = notices('darwin')
    mac.shown.showNotification(REQUEST, session('a'))
    mac.clock.at += 100
    mac.shown.showNotification(REQUEST, session('b'))
    mac.shown.clicked(1_000_200)
    mac.shown.clicked(5)
    expect(mac.opened).toEqual([undefined, undefined])
  })

  test('Send test is not taken for a session notice posted just before it', async () => {
    const mac = notices('darwin')
    mac.shown.showNotification(REQUEST, session('a'))
    mac.clock.at += 2_000
    const permission = createNotificationPermission({
      platform: 'darwin',
      macPermissions: {
        probe: async () => ({ id: 'notifications', state: 'granted', probedAt: '' }),
        openSettings: async () => ({ permissionId: 'notifications', settingsUrl: '' }),
      },
      api: mac.shown,
    })
    expect(await permission.sendTest()).toEqual({ sent: true })
    mac.shown.clicked(1_002_100)
    expect(mac.opened).toEqual([undefined])
    // Posted past the shell's own list, the test's click would open session a.
    const entry = readFileSync(join(import.meta.dir, '../shell/src/bun/index.ts'), 'utf8')
    const wiring = entry.split('createNotificationPermission({')[1]!.split('\n})')[0]
    expect(wiring).toContain('api: desktopNotices,')
  })
})

describe('a click on Linux', () => {
  test('is what notify-send prints', async () => {
    const linux = notices('linux', { stdout: 'default\n' })
    linux.shown.showNotification({ ...REQUEST, silent: true }, session('a'))
    await Bun.sleep(0)
    expect(linux.argvs).toEqual([
      [
        'notify-send',
        '--app-name=ADEA',
        '--action=default=Open',
        '--urgency=low',
        // A text that begins with a dash is never read as an option.
        '--',
        'ADEA',
        REQUEST.body,
      ],
    ])
    expect(linux.opened).toEqual([session('a')])
    expect(linux.posted).toEqual([])
  })

  test('a notice that was closed or expired opens nothing', async () => {
    const linux = notices('linux')
    linux.shown.showNotification(REQUEST, session('a'))
    await Bun.sleep(0)
    expect(linux.opened).toEqual([])
    expect(linux.posted).toEqual([])
  })

  test('a notify-send without actions still shows the notice; one waited out does not repeat', async () => {
    const old = notices('linux', { exitCode: 1, stderr: 'Unknown option --action=default=Open' })
    old.shown.showNotification(REQUEST, session('a'))
    await Bun.sleep(0)
    expect(old.posted).toEqual([[REQUEST]])

    const waited = notices('linux', { exitCode: 143, timedOut: true })
    waited.shown.showNotification(REQUEST, session('a'))
    await Bun.sleep(0)
    expect(waited.posted).toEqual([])
  })

  test('a notice already on screen is not posted again when notify-send fails after showing it', async () => {
    const failures: Partial<HostCommandOutcome>[] = [
      // A notification service without buttons: the notice is up, without a click.
      {
        exitCode: 1,
        stderr:
          'Actions are not supported by this notifications server. Displaying non-interactively.\n',
      },
      // Ended from outside (a logout), however long after the notice.
      { exitCode: 143 },
    ]
    for (const failure of failures) {
      const linux = notices('linux', failure)
      linux.shown.showNotification(REQUEST, session('a'))
      await Bun.sleep(0)
      expect(linux.posted).toEqual([])
    }
  })
})

test('Windows posts through Electrobun, which reports no click', () => {
  const windows = notices('win32')
  windows.shown.showNotification(REQUEST, session('a'))
  expect(windows.posted).toEqual([[REQUEST]])
  expect(windows.argvs).toEqual([])
})

describe('the place a clicked notice opens', () => {
  function opens(current: (target: NoticeTarget) => boolean = () => true) {
    const events: string[] = []
    const clock = { at: 0 }
    const box = createNoticeOpens({
      announce: () => events.push('announce'),
      present: () => events.push('present'),
      current,
      now: () => clock.at,
    })
    return { box, events, clock }
  }

  test('waits for the page once, with the window brought forward', () => {
    const { box, events } = opens()
    box.open(session('a'))
    expect(events).toEqual(['announce', 'present'])
    expect(box.take()).toEqual(session('a'))
    expect(box.take()).toBeNull()
  })

  test('a closed session, or one of another account, only brings ADEA forward', () => {
    let exists = false
    const { box, events } = opens(() => exists)
    box.open(session('a'))
    expect(events).toEqual(['present'])
    exists = true
    expect(box.take()).toBeNull()
    // Signed out between the click and the page's take.
    box.open(session('a'))
    exists = false
    expect(box.take()).toBeNull()
  })

  test('a page that comes up much later stays where it is', () => {
    const { box, clock } = opens()
    box.open(session('a'))
    clock.at += 61_000
    expect(box.take()).toBeNull()
  })

  test('a later click without a place replaces the one before', () => {
    const { box } = opens()
    box.open(session('a'))
    box.open(undefined)
    expect(box.take()).toBeNull()
  })

  test('comes from the activity link', () => {
    expect(noticeTarget({ runtimeSessionId: 'a' }, 'runtime:1')).toEqual(session('a'))
    expect(noticeTarget({ workspaceId: 'w', channelId: 'c' }, 'local:w')).toEqual({
      kind: 'conversation',
      workspaceId: 'w',
      channelId: 'c',
      scopeKey: 'local:w',
    })
    expect(noticeTarget({}, 'local:w')).toBeUndefined()
  })
})
