import { describe, expect, test } from 'bun:test'
import { servicePlan } from './service'
import { WINDOWS_DIRECT_FIREWALL_RULE } from './service-units'

describe('Windows service Direct firewall plan', () => {
  test('includes netsh inbound TCP 3290 firewall open and close steps when --listen is set', () => {
    const plan = servicePlan({
      platform: 'win32',
      command: ['C:\\Adea\\bin\\adea.cmd', 'serve', '--listen=all', '--dev-runtime'],
      dataDir: 'C:\\ProgramData\\Adea',
      windowsUser: 'S-1-5-21-1-2-3-1001',
      systemRoot: 'C:\\Windows',
    })
    expect(plan.firewall).toBeDefined()
    expect(plan.firewall?.open).toEqual([
      {
        argv: [
          'C:\\Windows\\System32\\netsh.exe',
          'advfirewall',
          'firewall',
          'delete',
          'rule',
          `name=${WINDOWS_DIRECT_FIREWALL_RULE}`,
        ],
        tolerate: true,
      },
      {
        argv: [
          'C:\\Windows\\System32\\netsh.exe',
          'advfirewall',
          'firewall',
          'add',
          'rule',
          `name=${WINDOWS_DIRECT_FIREWALL_RULE}`,
          'dir=in',
          'action=allow',
          'protocol=TCP',
          'localport=3290',
        ],
      },
    ])
    expect(plan.firewall?.close).toEqual([
      [
        'C:\\Windows\\System32\\netsh.exe',
        'advfirewall',
        'firewall',
        'delete',
        'rule',
        `name=${WINDOWS_DIRECT_FIREWALL_RULE}`,
      ],
    ])
    expect(plan.firewall?.hint).toContain('localport=3290')
  })

  test('omits firewall rule when --listen is absent', () => {
    const plan = servicePlan({
      platform: 'win32',
      command: ['C:\\Adea\\bin\\adea.cmd', 'serve'],
      dataDir: 'C:\\ProgramData\\Adea',
      windowsUser: 'S-1-5-21-1-2-3-1001',
      systemRoot: 'C:\\Windows',
    })
    expect(plan.firewall).toBeUndefined()
  })
})
