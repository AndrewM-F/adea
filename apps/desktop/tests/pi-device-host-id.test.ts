// The OS machine id behind a machine's host id: read from the platform's own source, normalized,
// and absent rather than guessed when it cannot be read.
import { describe, expect, test } from 'bun:test'

import { hostIdFor, readOsMachineId } from '../shell/src/pi-device/host-id'

const never = () => {
  throw new Error('not expected')
}

describe('OS machine id', () => {
  test('Linux reads /etc/machine-id, then the D-Bus copy', () => {
    const files: Record<string, string> = {
      '/etc/machine-id': 'B1946AC92492D2347C6235B4D2611184\n',
    }
    const read = (path: string) => {
      const text = files[path]
      if (text === undefined) throw new Error('ENOENT')
      return text
    }
    expect(readOsMachineId('linux', never, read)).toBe('b1946ac92492d2347c6235b4d2611184')
    const dbus = (path: string) => {
      if (path === '/var/lib/dbus/machine-id') return 'c0ffee00c0ffee00c0ffee00c0ffee00'
      throw new Error('ENOENT')
    }
    expect(readOsMachineId('linux', never, dbus)).toBe('c0ffee00c0ffee00c0ffee00c0ffee00')
  })

  test('macOS reads the IOPlatformUUID', () => {
    const run = (command: string, args: readonly string[]) => {
      expect(command).toBe('/usr/sbin/ioreg')
      expect(args).toEqual(['-rd1', '-c', 'IOPlatformExpertDevice'])
      return '  "IOPlatformUUID" = "564D1A2B-3C4D-5E6F-7A8B-9C0D1E2F3A4B"\n'
    }
    expect(readOsMachineId('darwin', run, never)).toBe('564d1a2b-3c4d-5e6f-7a8b-9c0d1e2f3a4b')
  })

  test('Windows reads the MachineGuid', () => {
    const run = () =>
      '\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography\r\n    MachineGuid    REG_SZ    0f8fad5b-d9cb-469f-a165-70867728950e\r\n'
    expect(readOsMachineId('win32', run, never)).toBe('0f8fad5b-d9cb-469f-a165-70867728950e')
  })

  test('is absent when it cannot be read or does not look like one', () => {
    expect(readOsMachineId('linux', never, never)).toBeUndefined()
    expect(readOsMachineId('linux', never, () => 'not a machine id!')).toBeUndefined()
    expect(readOsMachineId('darwin', () => 'no uuid here', never)).toBeUndefined()
    expect(readOsMachineId('freebsd', never, never)).toBeUndefined()
  })

  test('the host id is a salted SHA-256 hex digest', () => {
    const id = hostIdFor('00000000-0000-4000-8000-000000000001', 'b1946ac92492d2347c6235b4d2611184')
    expect(id).toMatch(/^[0-9a-f]{64}$/)
    expect(id).not.toContain('b1946ac9')
  })
})
