import { describe, expect, test } from 'bun:test'

import { detectPasswordPrompt } from '../src/terminal/password-prompt'

describe('detectPasswordPrompt', () => {
  test('detects SSH, sudo, passphrase, git and PIN prompts', () => {
    expect(detectPasswordPrompt("user@host's password: ")).toBe("user@host's password")
    expect(detectPasswordPrompt('[sudo] password for amf: ')).toBe('[sudo] password for amf')
    expect(detectPasswordPrompt('Password:')).toBe('Password')
    expect(detectPasswordPrompt("Enter passphrase for key '/Users/amf/.ssh/id_ed25519': ")).toBe(
      "Enter passphrase for key '/Users/amf/.ssh/id_ed25519'"
    )
    expect(detectPasswordPrompt("Password for 'https://user@github.com': ")).toBe(
      "Password for 'https://user@github.com'"
    )
    expect(detectPasswordPrompt("Enter PIN for 'PIV_II': ")).toBe("Enter PIN for 'PIV_II'")
    expect(detectPasswordPrompt('Retype new password: ')).toBe('Retype new password')
  })

  test('ignores normal output, shell prompts, and structured keys', () => {
    expect(detectPasswordPrompt('')).toBeUndefined()
    expect(detectPasswordPrompt('   ')).toBeUndefined()
    expect(detectPasswordPrompt('amf@mac:~/password-manager $ ')).toBeUndefined()
    expect(detectPasswordPrompt('INFO: wrong password, retrying')).toBeUndefined()
    expect(detectPasswordPrompt('  "password":')).toBeUndefined()
    expect(detectPasswordPrompt("  'password':")).toBeUndefined()
    expect(detectPasswordPrompt('Continue? (y/N) ')).toBeUndefined()
  })
})
