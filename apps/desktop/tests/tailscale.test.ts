// Tailnet machines suggested beside the SSH config's hosts. No daemon is needed:
// `tailscale status --json` is replaced by a recorded answer.
import { describe, expect, test } from 'bun:test'

import { parseTailnetPeers, tailscaleCommand } from '../shell/src/herdr-core/tailscale'

function status(peers: Record<string, unknown>[], backend = 'Running'): string {
  return JSON.stringify({
    BackendState: backend,
    Self: { HostName: 'this-mac', DNSName: 'this-mac.tail1234.ts.net.', Online: true },
    Peer: Object.fromEntries(peers.map((peer, index) => [`nodekey:${index}`, peer])),
  })
}

describe('the tailnet', () => {
  test('lists online machines by MagicDNS name, sorted, and leaves phones and offline ones out', () => {
    expect(
      parseTailnetPeers(
        status([
          {
            HostName: 'gpu',
            DNSName: 'gpu.tail1234.ts.net.',
            TailscaleIPs: ['100.64.0.2', 'fd7a:115c:a1e0::2'],
            Online: true,
            OS: 'linux',
          },
          {
            HostName: 'build',
            DNSName: 'build.tail1234.ts.net.',
            TailscaleIPs: ['100.64.0.3'],
            Online: true,
            OS: 'macOS',
          },
          { HostName: 'phone', DNSName: 'phone.tail1234.ts.net.', Online: true, OS: 'iOS' },
          { HostName: 'old', DNSName: 'old.tail1234.ts.net.', Online: false, OS: 'linux' },
        ])
      )
    ).toEqual([
      { label: 'build', host: 'build.tail1234.ts.net' },
      { label: 'gpu', host: 'gpu.tail1234.ts.net' },
    ])
  })

  test('without MagicDNS a machine is reached by its tailnet IPv4 address', () => {
    expect(
      parseTailnetPeers(
        status([
          { HostName: 'nas', DNSName: '', TailscaleIPs: ['fd7a::5', '100.64.0.5'], Online: true },
        ])
      )
    ).toEqual([{ label: 'nas', host: '100.64.0.5' }])
  })

  test('a stopped daemon, junk or an option-shaped name gives nothing', () => {
    expect(
      parseTailnetPeers(status([{ HostName: 'x', DNSName: 'x.ts.net.', Online: true }], 'Stopped'))
    ).toEqual([])
    expect(parseTailnetPeers('not json')).toEqual([])
    expect(parseTailnetPeers('null')).toEqual([])
    expect(
      parseTailnetPeers(
        status([{ HostName: '-oProxyCommand=x', DNSName: '-oProxyCommand=x.', Online: true }])
      )
    ).toEqual([])
  })

  test('the command is found on PATH, else inside the macOS app, else not at all', () => {
    expect(
      tailscaleCommand(
        () => '/usr/bin/tailscale',
        () => false
      )
    ).toBe('/usr/bin/tailscale')
    expect(
      tailscaleCommand(
        () => null,
        () => true
      )
    ).toBe('/Applications/Tailscale.app/Contents/MacOS/Tailscale')
    expect(
      tailscaleCommand(
        () => null,
        () => false
      )
    ).toBeUndefined()
  })
})
