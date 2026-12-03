import { describe, expect, test } from 'bun:test'

import {
  directFolderHostId,
  LOCAL_FOLDER_HOST_ID,
  sshFolderHostId,
} from '@adea-ai/types/machine-host'

import {
  directMachineReach,
  localOsName,
  machineReach,
  navHostOf,
  resolveHostDisplay,
} from '../src/machines/host-display'

describe('resolveHostDisplay', () => {
  test('this computer is a monitor with no state of its own', () => {
    const display = resolveHostDisplay({ hostId: LOCAL_FOLDER_HOST_ID, os: 'macOS' })
    expect(display).toEqual({
      title: 'This computer',
      kind: 'this-computer',
      descriptorLine: 'macOS',
      state: 'here',
      off: false,
      label: 'On this computer · macOS',
    })
  })

  test('this computer keeps the nickname the person gave it', () => {
    const display = resolveHostDisplay({ hostId: LOCAL_FOLDER_HOST_ID, nickname: 'Work Mac' })
    expect(display.title).toBe('Work Mac')
    expect(display.kind).toBe('this-computer')
    expect(display.label).toBe('On Work Mac')
  })

  test('the title is the nickname, then the machine name; the hostname never retitles a row', () => {
    const named = resolveHostDisplay({
      hostId: sshFolderHostId('devbox'),
      name: 'devbox',
      hostname: 'ip-10-0-0-4',
      os: 'Linux',
      reach: 'reachable',
    })
    expect(named.title).toBe('devbox')
    expect(named.descriptorLine).toBe('Linux · ip-10-0-0-4 · reachable')
    expect(named.label).toBe('On devbox · Linux · ip-10-0-0-4 · reachable')

    const nicknamed = resolveHostDisplay({
      hostId: sshFolderHostId('devbox'),
      name: 'devbox',
      nickname: 'Build box',
      kind: 'laptop',
      hostname: 'ip-10-0-0-4',
    })
    expect(nicknamed.title).toBe('Build box')
    expect(nicknamed.kind).toBe('laptop')
    // Nothing known about its state yet: no state word, and not off.
    expect(nicknamed.descriptorLine).toBe('ip-10-0-0-4')
    expect(nicknamed.off).toBe(false)
  })

  test('a hostname equal to the title is not repeated', () => {
    const display = resolveHostDisplay({
      hostId: sshFolderHostId('devbox'),
      name: 'devbox',
      hostname: 'DevBox',
      reach: 'connecting',
    })
    expect(display.descriptorLine).toBe('connecting')
  })

  test('without a name the host id names it; an undescribed machine is a server', () => {
    const display = resolveHostDisplay({ hostId: directFolderHostId('box 1') })
    expect(display.title).toBe('box 1')
    expect(display.kind).toBe('server')
    expect(display.descriptorLine).toBeNull()
    expect(display.label).toBe('On box 1')
  })

  test('unreachable and needing a login are off; the state is in the words', () => {
    expect(
      resolveHostDisplay({ hostId: sshFolderHostId('a'), name: 'a', reach: 'unreachable' })
    ).toMatchObject({ off: true, label: 'On a · unreachable' })
    expect(
      resolveHostDisplay({ hostId: sshFolderHostId('a'), name: 'a', reach: 'needs_login' })
    ).toMatchObject({ off: true, label: 'On a · needs a login' })
    expect(
      resolveHostDisplay({
        hostId: sshFolderHostId('a'),
        name: 'a',
        kind: 'cloud',
        reach: 'reachable',
      })
    ).toMatchObject({ off: false, kind: 'cloud' })
  })

  test('no text uses an em dash', () => {
    const display = resolveHostDisplay({
      hostId: sshFolderHostId('a'),
      name: 'a',
      os: 'Linux',
      hostname: 'b',
      reach: 'needs_login',
    })
    expect(display.label).not.toContain(String.fromCodePoint(0x2014))
  })
})

describe('reachability and platform', () => {
  test('SSH and direct states map to reachability', () => {
    expect(machineReach('connected')).toBe('reachable')
    expect(machineReach('needs_login')).toBe('needs_login')
    expect(directMachineReach('reachable')).toBe('reachable')
    expect(directMachineReach('paired')).toBe('unknown')
    expect(directMachineReach('revoked')).toBe('unreachable')
  })

  test('the browser platform names the OS when it can', () => {
    expect(localOsName('MacIntel')).toBe('macOS')
    expect(localOsName('Win32')).toBe('Windows')
    expect(localOsName('Linux x86_64')).toBe('Linux')
    expect(localOsName('')).toBeUndefined()
    expect(localOsName('FreeBSD')).toBeUndefined()
  })

  test('a display becomes the mark a row shows', () => {
    const display = resolveHostDisplay({
      hostId: sshFolderHostId('a'),
      name: 'a',
      reach: 'unreachable',
    })
    expect(navHostOf(display)).toEqual({
      kind: 'server',
      title: 'a',
      label: 'On a · unreachable',
      off: true,
    })
  })
})
