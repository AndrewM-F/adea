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
  discoverSshHosts,
  knownHostsLookup,
  listConfigAliases,
  parseKnownHosts,
  parseKnownKeys,
  parseResolvedHost,
  parseSshConfigLine,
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

describe('discovery, as T3 Code does it', () => {
  let home: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'adea-ssh-discover-'))
    mkdirSync(join(home, '.ssh', 'conf.d'), { recursive: true })
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  test('config lines split as OpenSSH splits them: quotes, escapes, "=" and comments', () => {
    expect(parseSshConfigLine('Host "two words" plain')).toEqual({
      directive: 'host',
      args: ['two words', 'plain'],
    })
    expect(parseSshConfigLine('  HostName=box\\ one # note')).toEqual({
      directive: 'hostname',
      args: ['box one'],
    })
    expect(parseSshConfigLine('Host "unclosed')).toEqual({ directive: 'host', args: null })
    expect(parseSshConfigLine('# only a comment')).toBeNull()
  })

  test('known_hosts names in the clear are read; hashed lines and wildcards are not', () => {
    expect(
      parseKnownHosts(
        [
          `|1|salt=|hash= ssh-ed25519 ${ED25519}`,
          `*.corp ssh-ed25519 ${ED25519}`,
          `!bad ssh-ed25519 ${ED25519}`,
          `build.example.com,10.0.0.9 ssh-ed25519 ${ED25519}`,
          `[git.example.com]:2222 ssh-ed25519 ${ED25519}`,
          `@cert-authority ca.example.com ssh-ed25519 ${ED25519}`,
          `@revoked old.example.com ssh-ed25519 ${ED25519}`,
        ].join('\n')
      )
    ).toEqual([
      { hostname: '10.0.0.9', port: null },
      { hostname: 'build.example.com', port: null },
      { hostname: 'ca.example.com', port: null },
      { hostname: 'git.example.com', port: 2222 },
    ])
  })

  test('Include globs match like OpenSSH: byte-sorted, dot files only by name, nested once', () => {
    writeFileSync(
      join(home, '.ssh', 'config'),
      'Include conf.d/* ~/.ssh/conf.d/../extra\nHost main\n'
    )
    writeFileSync(join(home, '.ssh', 'conf.d', 'b'), 'Host bravo\n')
    writeFileSync(join(home, '.ssh', 'conf.d', 'A'), 'Host upper\n')
    writeFileSync(join(home, '.ssh', 'conf.d', '.hidden'), 'Host hidden\n')
    writeFileSync(join(home, '.ssh', 'extra'), 'Include ~/.ssh/config\nHost extra\n')
    expect(discoverSshHosts({ home }).map((host) => host.alias)).toEqual([
      'upper',
      'bravo',
      'extra',
      'main',
    ])
  })

  test('known_hosts adds the hosts no alias covers, after the config hosts', () => {
    writeFileSync(
      join(home, '.ssh', 'config'),
      [
        'Host devbox',
        '  HostName 10.0.0.4',
        'Host git',
        '  HostName git.example.com',
        '  Port 2222',
        'Host *',
        '  User me',
      ].join('\n')
    )
    writeFileSync(
      join(home, '.ssh', 'known_hosts'),
      [
        `10.0.0.4 ssh-ed25519 ${ED25519}`,
        `[git.example.com]:2222 ssh-ed25519 ${ED25519}`,
        `[git.example.com]:22 ssh-ed25519 ${ED25519}`,
        `build.example.com ssh-ed25519 ${ED25519}`,
        `|1|salt=|hash= ssh-ed25519 ${ED25519}`,
        `-oProxyCommand=x ssh-ed25519 ${ED25519}`,
      ].join('\n')
    )
    expect(discoverSshHosts({ home })).toEqual([
      { alias: 'devbox', hostname: '10.0.0.4', port: null, source: 'ssh-config' },
      { alias: 'git', hostname: 'git.example.com', port: null, source: 'ssh-config' },
      {
        alias: 'build.example.com',
        hostname: 'build.example.com',
        port: null,
        source: 'known-hosts',
      },
      { alias: 'git.example.com', hostname: 'git.example.com', port: 22, source: 'known-hosts' },
    ])
  })
})

describe('an SSH config fixture with Include, a wildcard Host and ProxyJump (adea#331)', () => {
  let home: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'adea-ssh-fixture-'))
    mkdirSync(join(home, '.ssh', 'config.d'), { recursive: true })
    writeFileSync(
      join(home, '.ssh', 'config'),
      [
        'Include config.d/*',
        'Host lab-*',
        '  HostName %h.corp.example',
        '  ProxyJump bastion',
        'Host lab-a lab-b',
        '  User builder',
        'Host bastion',
        '  HostName 203.0.113.9',
        'Host *',
        '  IdentitiesOnly yes',
      ].join('\n')
    )
    writeFileSync(
      join(home, '.ssh', 'config.d', 'work'),
      ['Host gpu', '  HostName 10.1.2.3', '  Port 2200', '  ProxyJump bastion'].join('\n')
    )
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  test('lists included hosts first, wildcard-expanded names, and never the patterns', () => {
    expect(discoverSshHosts({ home, knownHostsPaths: [] })).toEqual([
      { alias: 'gpu', hostname: '10.1.2.3', port: null, source: 'ssh-config' },
      { alias: 'lab-a', hostname: 'lab-a.corp.example', port: null, source: 'ssh-config' },
      { alias: 'lab-b', hostname: 'lab-b.corp.example', port: null, source: 'ssh-config' },
      { alias: 'bastion', hostname: '203.0.113.9', port: null, source: 'ssh-config' },
    ])
  })

  test('where each alias really goes is what ssh -G says, jump hosts included', async () => {
    const answers: Record<string, string> = {
      gpu: sshG({ hostname: '10.1.2.3', port: '2200', proxyjump: 'bastion' }),
      'lab-a': sshG({ hostname: 'lab-a.corp.example', user: 'builder', proxyjump: 'bastion' }),
      'lab-b': sshG({ hostname: 'lab-b.corp.example', user: 'builder', proxyjump: 'bastion' }),
      bastion: sshG({ hostname: '203.0.113.9' }),
    }
    const machines = createMachines({
      core: { ready: Promise.resolve() } as unknown as CoreHost,
      knownHostsPath: join(home, 'adea_known_hosts'),
      ssh: {
        aliases: () => [],
        discover: () => discoverSshHosts({ home, knownHostsPaths: [] }),
        resolve: async (target) => answers[target.host],
        findKnown: async () => '',
      },
      keyscan: async () => '',
    })
    const hosts = await machines.configHosts()
    expect(
      hosts.map((host) => [host.alias, host.hostname, host.port, host.proxied ?? false])
    ).toEqual([
      ['gpu', '10.1.2.3', 2200, true],
      ['lab-a', 'lab-a.corp.example', 22, true],
      ['lab-b', 'lab-b.corp.example', 22, true],
      ['bastion', '203.0.113.9', 22, false],
    ])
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
      {
        alias: 'devbox',
        hostname: '10.0.0.4',
        port: 2222,
        user: 'me',
        known: true,
        source: 'ssh-config',
      },
      {
        alias: 'gpu',
        hostname: 'gpu.internal',
        port: 22,
        user: 'me',
        known: false,
        source: 'ssh-config',
        // ProxyJump, as ssh -G resolved it: the picker says it goes through another host.
        proxied: true,
      },
    ])
  })

  test('an alias with an underscore is listed, and its key can be read', async () => {
    resolves.gpu_box = sshG({ hostname: '10.0.0.9' })
    const list = createMachines({
      core,
      knownHostsPath,
      ssh: { ...tools, aliases: () => ['gpu_box'] },
      keyscan: async (target) => `${target.host} ssh-ed25519 ${ED25519}\n`,
    })
    expect((await list.configHosts()).map((host) => host.alias)).toEqual(['gpu_box'])
    expect(await list.scanHostKeys({ host: 'gpu_box' })).toMatchObject([{ host: '10.0.0.9' }])
  })

  // A host whose config opens tmux on login: ssh refuses Core's command beside a RemoteCommand, and
  // a forced terminal garbles Core's stream.
  test('Core runs its own command, without a terminal, on a host set up to open a program', async () => {
    let via = ''
    const list = createMachines({
      core: {
        ready: Promise.resolve(),
        connection: () => ({
          request: async (method: string, params: { via: string }) => {
            if (method === 'machine.add') via = params.via
            return { machines: [{ name: 'gpu', host: 'gpu', state: 'connected', version: '1' }] }
          },
        }),
      } as unknown as CoreHost,
      knownHostsPath,
      ssh: tools,
      keyscan: async (target) => `${target.host} ssh-ed25519 ${ED25519}\n`,
    })
    resolves.gpu = sshG({ hostname: '10.0.0.9' })
    list.trustHostKey((await list.scanHostKeys({ host: 'gpu' }))[0]!)
    await list.add({ name: 'gpu', host: 'gpu' })
    expect(via).toContain(' -o RemoteCommand=none ')
    expect(via).toContain(' -o RequestTTY=no ')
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

  test('known_hosts hosts follow, with their port, unless ssh resolves them to a config host', async () => {
    resolves['build.example.com'] = sshG({ hostname: 'build.example.com' })
    resolves['10.0.0.4'] = sshG({ hostname: '10.0.0.4', port: '2222' })
    const list = createMachines({
      core,
      knownHostsPath,
      ssh: {
        ...tools,
        discover: () => [
          { alias: 'devbox', hostname: 'devbox', port: null, source: 'ssh-config' },
          { alias: '10.0.0.4', hostname: '10.0.0.4', port: 2222, source: 'known-hosts' },
          {
            alias: 'build.example.com',
            hostname: 'build.example.com',
            port: 2200,
            source: 'known-hosts',
          },
        ],
      },
      keyscan: async () => '',
    })
    const hosts = await list.configHosts()
    expect(hosts.map((host) => [host.alias, host.source])).toEqual([
      ['devbox', 'ssh-config'],
      ['build.example.com', 'known-hosts'],
    ])
    expect(asked.at(-1)).toEqual({ host: 'build.example.com', port: 2200 })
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
