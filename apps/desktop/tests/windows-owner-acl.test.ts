// Owner-only access lists on Windows (shell/src/windows-owner-acl.ts): the SDDL reading, the
// icacls commands, and the file secret store's refusals. icacls and whoami are simulated here so
// this runs on every platform; tests/cli.test.ts checks the real access lists on a Windows host.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { CliSecretStoreError, createFileSecretStore } from '../shell/src/cli/secret-store'
import {
  broadGrants,
  createWindowsOwnerAcl,
  ownerOnlyFixCommand,
  parseSddlDacl,
  sddlFromIcaclsSave,
  windowsSystemTool,
  withoutModulePath,
  type AclCommandRunner,
} from '../shell/src/windows-owner-acl'

const USER = 'S-1-5-21-1004336348-1177238915-682003330-1001'
const OWNER_ONLY = `D:PAI(A;OICI;FA;;;${USER})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`
// What a folder made under C:\work inherits from the drive.
const DRIVE_DEFAULT =
  'D:AI(A;ID;FA;;;BA)(A;OICIIOID;GA;;;BA)(A;ID;FA;;;SY)(A;OICIIOID;GA;;;SY)(A;OICIID;0x1200a9;;;BU)(A;ID;0x1301bf;;;AU)(A;OICIIOID;SDGXGWGR;;;AU)'
// A profile folder (%LOCALAPPDATA%): inherited, but only the user, SYSTEM and Administrators.
const PROFILE = `D:AI(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;${USER})`

const directories: string[] = []
function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), 'adea-acl-test-'))
  directories.push(directory)
  return directory
}
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

/** icacls `/save` writes UTF-16LE: a line naming the file, then its descriptor. */
function saved(name: string, sddl: string): Buffer {
  return Buffer.concat([
    Buffer.from([0xff, 0xfe]),
    Buffer.from(`${name}\r\n${sddl}\r\n`, 'utf16le'),
  ])
}

/** A simulated icacls and whoami over an in-memory access list per path. */
function simulated(acls: Map<string, string>, calls: string[][] = []): AclCommandRunner {
  return (command, args) => {
    calls.push([command, ...args])
    if (command === 'whoami')
      return {
        status: 0,
        stdout: `"host\\amf","${USER.toLowerCase()}"\r\n`,
        stderr: '',
      }
    const [path, operation, target] = args
    if (operation === '/save') {
      // A path with no list of its own inherits its folder's, as a new file does.
      const sddl = acls.get(path!) ?? (existsSync(path!) ? acls.get(dirname(path!)) : undefined)
      if (sddl === undefined)
        return {
          status: 2,
          stdout: '',
          stderr: 'The system cannot find the file',
        }
      writeFileSync(target!, saved('x', sddl))
      return { status: 0, stdout: '', stderr: '' }
    }
    if (operation === '/inheritance:r') {
      acls.set(path!, OWNER_ONLY)
      return { status: 0, stdout: '', stderr: '' }
    }
    return { status: 5, stdout: '', stderr: 'unexpected' }
  }
}

test('Windows PowerShell never inherits the module folders of PowerShell 7', () => {
  expect(withoutModulePath({ PSModulePath: 'C:\\7', PSMODULEPATH: 'C:\\7', Path: 'C:\\' })).toEqual(
    {
      Path: 'C:\\',
    }
  )
})

describe('reading an access list', () => {
  test('names every principal besides the user, SYSTEM and Administrators that holds a grant', () => {
    expect(broadGrants(OWNER_ONLY, USER)).toEqual([])
    expect(broadGrants(PROFILE, USER)).toEqual([])
    expect(broadGrants(DRIVE_DEFAULT, USER)).toEqual(['Users', 'Authenticated Users'])
    // Another user's SID, Everyone, and an inherit-only grant that reaches every new file.
    expect(broadGrants(`${OWNER_ONLY}(A;;FR;;;S-1-5-21-1-2-3-1002)`, USER)).toEqual([
      'S-1-5-21-1-2-3-1002',
    ])
    expect(broadGrants(`${OWNER_ONLY}(A;OICIIO;FR;;;WD)`, USER)).toEqual(['Everyone'])
    expect(broadGrants(`D:(A;;FA;;;S-1-1-0)`, USER)).toEqual(['Everyone'])
    // A deny entry grants nothing; a null DACL grants everyone everything.
    expect(broadGrants(`${OWNER_ONLY}(D;;FA;;;BU)`, USER)).toEqual([])
    expect(broadGrants('D:NO_ACCESS_CONTROL', USER)).toEqual(['Everyone (no access list)'])
  })

  test('reads only the DACL of a full descriptor and refuses a malformed one', () => {
    expect(parseSddlDacl(`O:BAG:SY${OWNER_ONLY}S:AI(AU;SA;FA;;;WD)`)).toHaveLength(3)
    expect(() => parseSddlDacl('O:BA')).toThrow(/no DACL/)
    expect(() => parseSddlDacl('D:(A;;FA)')).toThrow(/malformed/)
  })

  test('decodes what icacls /save writes, with or without a byte-order mark', () => {
    expect(sddlFromIcaclsSave(saved('secrets', OWNER_ONLY))).toBe(OWNER_ONLY)
    expect(sddlFromIcaclsSave(Buffer.from(`secrets\r\n${OWNER_ONLY}\r\n`, 'utf16le'))).toBe(
      OWNER_ONLY
    )
    expect(sddlFromIcaclsSave(Buffer.from(`secrets\n${OWNER_ONLY}\n`))).toBe(OWNER_ONLY)
    expect(() => sddlFromIcaclsSave(Buffer.from('secrets\r\n', 'utf16le'))).toThrow()
  })
})

describe('setting and checking owner-only access', () => {
  test('a folder it makes gets an owner-only list; one that existed is checked, never changed', () => {
    const root = scratch()
    const acls = new Map<string, string>()
    const calls: string[][] = []
    const acl = createWindowsOwnerAcl({ run: simulated(acls, calls) })
    const made = join(root, 'data')
    acl.ensureDirectory(made)
    expect(calls).toContainEqual([
      'icacls',
      made,
      '/inheritance:r',
      '/grant:r',
      `*${USER}:(OI)(CI)F`,
      '*S-1-5-18:(OI)(CI)F',
      '*S-1-5-32-544:(OI)(CI)F',
      '/Q',
    ])
    expect(acls.get(made)).toBe(OWNER_ONLY)

    const existing = join(root, 'existing')
    acl.ensureDirectory(existing)
    acls.set(existing, DRIVE_DEFAULT)
    calls.length = 0
    expect(() => acl.ensureDirectory(existing)).toThrow(/open to Users, Authenticated Users/)
    expect(calls.some((call) => call.includes('/inheritance:r'))).toBe(false)
    expect(acls.get(existing)).toBe(DRIVE_DEFAULT)
    // The SID is asked for once per checker.
    expect(calls.filter(([command]) => command === 'whoami')).toHaveLength(0)
  })

  test('the refusal says how to fix it, and an unreadable list fails closed', () => {
    const acl = createWindowsOwnerAcl({
      run: simulated(new Map([['C:\\work\\d', DRIVE_DEFAULT]])),
    })
    expect(() => acl.assert('C:\\work\\d')).toThrow(
      `make it owner-only with: ${ownerOnlyFixCommand('C:\\work\\d', USER, 'directory')}`
    )
    expect(ownerOnlyFixCommand('C:\\work\\d', USER, 'file')).toBe(
      `icacls "C:\\work\\d" /inheritance:r /grant:r *${USER}:F *S-1-5-18:F *S-1-5-32-544:F`
    )
    expect(() => acl.assert('C:\\missing')).toThrow(/could not read its access list/)
    const noUser = createWindowsOwnerAcl({
      run: () => ({ status: 1, stdout: '', stderr: '' }),
    })
    expect(() => noUser.userSid()).toThrow(/which Windows user/)
  })
})

describe('the file secret store on Windows', () => {
  test('makes its folder owner-only, and refuses a folder or a secret open to others', () => {
    const directory = join(scratch(), 'secrets')
    const acls = new Map<string, string>()
    const acl = createWindowsOwnerAcl({ run: simulated(acls) })
    const store = createFileSecretStore(directory, { platform: 'win32', acl })
    store.set('svc', 'acct', Buffer.from('seed'))
    expect(acls.get(directory)).toBe(OWNER_ONLY)
    // The new file inherits the folder's owner-only list; an inherited profile list passes too.
    expect(store.get('svc', 'acct')?.toString()).toBe('seed')
    const [name] = readdirSync(directory)
    const file = join(directory, name!)
    acls.set(file, PROFILE)
    expect(store.get('svc', 'acct')?.toString()).toBe('seed')

    acls.set(file, `${OWNER_ONLY}(A;;FR;;;BU)`)
    expect(() => store.get('svc', 'acct')).toThrow(CliSecretStoreError)
    expect(() => store.get('svc', 'acct')).toThrow(/open to Users/)
    acls.set(file, OWNER_ONLY)
    acls.set(directory, DRIVE_DEFAULT)
    expect(() => store.get('svc', 'acct')).toThrow(/open to Users, Authenticated Users/)
    expect(() => store.set('svc', 'acct', Buffer.from('x'))).toThrow(CliSecretStoreError)
    // Refused, not repaired.
    expect(acls.get(directory)).toBe(DRIVE_DEFAULT)
  })

  test('runs whoami and icacls from System32, never a same-named tool earlier on PATH', () => {
    // Git Bash puts GNU whoami ahead of the Windows one; it has no /user.
    expect(windowsSystemTool('whoami', 'D:\\Win')).toBe('D:\\Win\\System32\\whoami.exe')
    expect(windowsSystemTool('icacls', '')).toBe('C:\\Windows\\System32\\icacls.exe')
  })
})

describe('the owner of a path', () => {
  test('is read as a SID, with the path passed outside the command text', () => {
    const calls: {
      args: readonly string[]
      env?: Readonly<Record<string, string>>
    }[] = []
    const acl = createWindowsOwnerAcl({
      run: (command, args, env) => {
        calls.push({ args, ...(env ? { env } : {}) })
        return command === 'powershell'
          ? { status: 0, stdout: `${USER.toLowerCase()}\r\n`, stderr: '' }
          : { status: 1, stdout: '', stderr: '' }
      },
    })
    const path = "C:\\work\\it's $(here)"
    expect(acl.owner(path)).toBe(USER)
    expect(calls[0]!.env).toEqual({ ADEA_ACL_PATH: path })
    expect(calls[0]!.args.join(' ')).not.toContain('work')
  })

  test('an owner that cannot be read is an error, never a guess', () => {
    const acl = createWindowsOwnerAcl({
      run: () => ({ status: 1, stdout: '', stderr: 'denied' }),
    })
    expect(() => acl.owner('C:\\work')).toThrow('its owner cannot be read')
  })
})
