// Adding a machine from the person's own SSH setup: config aliases, what ssh
// resolves them to, and host keys their known_hosts already trusts. No sshd is
// needed: ssh and ssh-keygen are replaced by their recorded answers.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { CoreHost } from '../shell/src/herdr-core/host'
import { createMachines, MachineError, type SshTools } from '../shell/src/herdr-core/machines'
import {
  knownHostsLookup,
  listConfigAliases,
  parseKnownKeys,
  parseResolvedHost,
} from '../shell/src/herdr-core/ssh-config'

const ED25519 = 'AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C7okWi0dh2l9GKJl'
const RSA = 'AAAAB3NzaC1yc2EAAAADAQABAAABAQC7'

function sshG(values: Record<string, string>): string {
  const lines = { port: '22', user: 'me', hostkeyalias: 'none', proxyjump: 'none', ...values }
  return `${Object.entries(lines)
    .map(([key, value]) => `${key} ${value}`)
    .join('\n')}\n`
}

describe('the SSH config', () => {
  let home: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'adea-ssh-config-'))
    mkdirSync(join(home, '.ssh', 'conf.d'), { recursive: true })
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  test('names its concrete hosts in order, following Include, and leaves patterns out', () => {
    writeFileSync(
      join(home, '.ssh', 'config'),
      [
        '# my machines',
        'Host devbox gpu',
        '  HostName 10.0.0.4',
        'Host *.corp !bastion',
        'host=build',
        'Host "quoted-box"',
        'Include conf.d/*.conf ~/.ssh/extra',
        'Host *',
        '  ServerAliveInterval 30',
        'Host devbox',
      ].join('\n')
    )
    writeFileSync(join(home, '.ssh', 'conf.d', 'b.conf'), 'Host bravo\n')
    writeFileSync(join(home, '.ssh', 'conf.d', 'a.conf'), 'Host alpha # comment\n')
    writeFileSync(join(home, '.ssh', 'conf.d', 'skip.txt'), 'Host skipped\n')
    writeFileSync(join(home, '.ssh', 'extra'), 'Include extra\nHost extra-one\n')
    expect(listConfigAliases({ home })).toEqual([
      'devbox',
      'gpu',
      'build',
      'quoted-box',
      'alpha',
      'bravo',
      'extra-one',
    ])
  })

  test('a missing config names nothing', () => {
    expect(listConfigAliases({ home })).toEqual([])
  })

  test('a host name that could be read as an option is never listed', () => {
    writeFileSync(join(home, '.ssh', 'config'), 'Host -oProxyCommand=x ok;rm fine\n')
    expect(listConfigAliases({ home })).toEqual(['fine'])
  })
})

describe('what ssh resolves a host to', () => {
  test('reads host name, port and user, and whether a jump host is in the way', () => {
    expect(parseResolvedHost(sshG({ hostname: '10.0.0.4', port: '2222' }))).toEqual({
      hostname: '10.0.0.4',
      port: 2222,
      user: 'me',
      proxied: false,
    })
    expect(parseResolvedHost(sshG({ hostname: 'inner', proxyjump: 'bastion' }))?.proxied).toBe(true)
    expect(parseResolvedHost('nonsense')).toBeUndefined()
  })

  test('a HostKeyAlias is the name known_hosts is read by, without the port', () => {
    const host = parseResolvedHost(
      sshG({ hostname: '10.0.0.4', port: '2222', hostkeyalias: 'lab' })
    )!
    expect(knownHostsLookup(host)).toEqual({ host: 'lab', port: 22 })
    expect(knownHostsLookup({ ...host, hostKeyAlias: undefined } as never)).toEqual({
      host: '10.0.0.4',
      port: 2222,
    })
  })
})

describe('keys the person already trusts', () => {
  test('plain and hashed lines give their keys; markers and junk do not', () => {
    const output = [
      '# Host devbox found: line 3',
      `|1|salt=|hash= ssh-ed25519 ${ED25519}`,
      `devbox ssh-rsa ${RSA}`,
      `@cert-authority *.corp ssh-ed25519 ${ED25519}`,
      'devbox ssh-dss AAAA',
      `devbox ssh-ed25519 ${ED25519}`,
    ].join('\n')
    expect(parseKnownKeys(output)).toEqual([
      { keyType: 'ssh-ed25519', key: ED25519 },
      { keyType: 'ssh-rsa', key: RSA },
    ])
  })

  test('a revoked key for the host means nothing is trusted from there', () => {
    expect(
      parseKnownKeys(`devbox ssh-rsa ${RSA}\n@revoked devbox ssh-ed25519 ${ED25519}\n`)
    ).toEqual([])
  })
})

describe('machines from the SSH config', () => {
  let work: string
  let knownHostsPath: string
  let resolves: Record<string, string>
  let known: Record<string, string>
  let scanned: Array<{ host: string; port?: number }>
  const asked: Array<Readonly<{ host: string; port?: number; user?: string }>> = []

  const tools: SshTools = {
    aliases: () => Object.keys(resolves),
    resolve: async (target) => {
      asked.push(target)
      return resolves[target.host]
    },
    findKnown: async (lookup) => known[lookup] ?? '',
  }
  const core = { ready: Promise.resolve() } as unknown as CoreHost
  const machines = () =>
    createMachines({
      core,
      knownHostsPath,
      ssh: tools,
      keyscan: async (target) => {
        scanned.push(target)
        return `${target.host} ssh-ed25519 ${ED25519}\n`
      },
    })

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'adea-ssh-machines-'))
    knownHostsPath = join(work, 'known_hosts')
    resolves = {
      devbox: sshG({ hostname: '10.0.0.4', port: '2222' }),
      gpu: sshG({ hostname: 'gpu.internal', proxyjump: 'bastion' }),
    }
    known = { '[10.0.0.4]:2222': `|1|salt=|hash= ssh-ed25519 ${ED25519}\n` }
    scanned = []
    asked.length = 0
  })
  afterEach(() => rmSync(work, { recursive: true, force: true }))

  test('lists each alias as ssh resolves it, and whether its key is already trusted', async () => {
    expect(await machines().configHosts()).toEqual([
      { alias: 'devbox', hostname: '10.0.0.4', port: 2222, user: 'me', known: true },
      { alias: 'gpu', hostname: 'gpu.internal', port: 22, user: 'me', known: false },
    ])
  })

  test('tailnet machines follow the config hosts, once, under their short name', async () => {
    const tailnet = JSON.stringify({
      BackendState: 'Running',
      Peer: {
        a: {
          HostName: 'nas',
          DNSName: 'nas.tail1234.ts.net.',
          TailscaleIPs: ['100.64.0.5'],
          Online: true,
        },
        // The config already names this one, so it is not listed twice.
        b: { HostName: 'gpu', DNSName: 'gpu.internal.', Online: true },
      },
    })
    resolves['nas.tail1234.ts.net'] = sshG({ hostname: 'nas.tail1234.ts.net' })
    const list = createMachines({
      core,
      knownHostsPath,
      ssh: { ...tools, aliases: () => ['devbox', 'gpu'], tailnet: async () => tailnet },
      keyscan: async () => '',
    })
    const hosts = await list.configHosts()
    expect(hosts.map((host) => host.alias)).toEqual(['devbox', 'gpu', 'nas.tail1234.ts.net'])
    expect(hosts.at(-1)).toEqual({
      alias: 'nas.tail1234.ts.net',
      hostname: 'nas.tail1234.ts.net',
      port: 22,
      user: 'me',
      known: false,
      source: 'tailscale',
      label: 'nas',
    })
  })

  test('a key the person trusts is copied to Adea under the name ssh checks, and nothing else is', async () => {
    const list = machines()
    expect(await list.isTrusted({ host: 'devbox' })).toBe(false)
    const offers = await list.trustKnownHost({ host: 'devbox' })
    expect(offers.map((offer) => [offer.host, offer.port, offer.keyType])).toEqual([
      ['10.0.0.4', 2222, 'ssh-ed25519'],
    ])
    expect(readFileSync(knownHostsPath, 'utf8')).toBe(`[10.0.0.4]:2222 ssh-ed25519 ${ED25519}\n`)
    expect(await list.isTrusted({ host: 'devbox' })).toBe(true)
    // The same key by its address is the same trust; another port is not.
    expect(await list.isTrusted({ host: '10.0.0.4', port: 2222 })).toBe(true)
    expect(await list.isTrusted({ host: '10.0.0.4' })).toBe(false)
  })

  test('a host the person never trusted is refused, so the caller scans and asks instead', async () => {
    const failure = await machines()
      .trustKnownHost({ host: 'gpu' })
      .catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(MachineError)
    expect((failure as MachineError).code).toBe('host_key_untrusted')
  })

  test('a scan reads the key where ssh will connect, under the name ssh checks', async () => {
    const offers = await machines().scanHostKeys({ host: 'devbox' })
    expect(scanned).toEqual([{ host: '10.0.0.4', port: 2222 }])
    expect(offers[0]?.entry).toBe(`[10.0.0.4]:2222 ssh-ed25519 ${ED25519}`)
  })

  test('a host behind a jump host is not scanned directly', async () => {
    const failure = await machines()
      .scanHostKeys({ host: 'gpu' })
      .catch((error: unknown) => error)
    expect((failure as MachineError).code).toBe('host_key_scan_failed')
    expect(scanned).toEqual([])
  })

  test('what the person typed reaches ssh -G as overrides; an option-shaped host never does', async () => {
    await machines().isTrusted({ host: 'devbox', port: 2200, user: 'ops' })
    expect(asked).toEqual([{ host: 'devbox', port: 2200, user: 'ops' }])
    const failure = await machines()
      .trustKnownHost({ host: '-oProxyCommand=touch' })
      .catch((error: unknown) => error)
    expect((failure as MachineError).code).toBe('invalid_target')
    expect(asked).toHaveLength(1)
  })

  test('when ssh cannot resolve, the host is taken as written', async () => {
    known = { plain: `plain ssh-ed25519 ${ED25519}\n` }
    const offers = await machines().trustKnownHost({ host: 'plain' })
    expect(offers[0]?.host).toBe('plain')
    expect(offers[0]?.port).toBe(22)
  })
})
