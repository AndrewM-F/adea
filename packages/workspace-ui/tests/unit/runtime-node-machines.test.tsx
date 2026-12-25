import { afterAll, describe, expect, test } from 'bun:test'
import type { AgentHqApiClient, ApiRuntimeNode } from '@adea-ai/api-client'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { AgentHqQueryProvider } = await import('@adea-ai/data/provider')
const { default: RuntimeNodesPane } = await import('../../src/runtime-nodes-pane')
const { forgettablePath, linkedDirectoryEntries, runtimeNodeMachines, STALE_PATH_AFTER_MS } =
  await import('../../src/runtime-node-machines')
const { until } = await import('./until')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const NOW = Date.now()
const ago = (ms: number) => new Date(NOW - ms).toISOString()
const DAY = 24 * 60 * 60 * 1_000

function node(
  id: string,
  input: Partial<ApiRuntimeNode> & { machineKey?: string; matchedBy?: 'host' | 'name' | 'single' }
): ApiRuntimeNode {
  const { machineKey, matchedBy, ...rest } = input
  return {
    id,
    controlPlaneRuntimeNodeRefId: `rnr_${id.toUpperCase().padEnd(26, '0').slice(0, 26)}`,
    kind: 'local_device',
    displayName: 'omarchy',
    health: 'healthy',
    pairingState: 'paired',
    lastProofAt: ago(60_000),
    lastSeenAt: ago(60_000),
    platform: 'linux-x64',
    softwareVersion: '0.168.4',
    deviceOnline: { state: 'unknown', dependency: 'x' },
    ...(machineKey ? { machine: { key: machineKey, matchedBy: matchedBy ?? 'host' } } : {}),
    ...rest,
  } as ApiRuntimeNode
}

// omarchy as the report found it: the desktop app, `adea serve` (revoked) and an old pairing.
const desktop = node('desktop', { install: 'desktop', machineKey: 'host:desktop' })
const server = node('server', {
  install: 'server',
  displayName: 'connect-omarchy',
  softwareVersion: '0.162.0',
  pairingState: 'revoked',
  machineKey: 'host:desktop',
})
const old = node('old', {
  softwareVersion: '0.142.0',
  lastProofAt: ago(17 * DAY),
  lastSeenAt: ago(17 * DAY),
  machineKey: 'host:desktop',
  matchedBy: 'name',
})
const studio = node('studio', { displayName: 'studio', platform: 'darwin-arm64' })

/** Forget in the confirmation dialog, once it is open. */
const confirmForget = () =>
  [...document.querySelectorAll('button')].find(
    (button) => button.textContent?.trim() === 'Forget' && !button.getAttribute('aria-label')
  )

describe('machines from runtime nodes', () => {
  test('one machine per key, named by its freshest live path, labelled when guessed', () => {
    const machines = runtimeNodeMachines([old, desktop, server, studio])
    expect(machines.map((machine) => machine.key)).toEqual(['host:desktop', 'studio'])
    expect(machines[0]!.nodes.map((entry) => entry.id)).toEqual(['old', 'desktop', 'server'])
    expect(machines[0]!.primary.id).toBe('desktop')
    expect(machines[0]!.guessed).toBe(true)
    expect(machines[1]!.guessed).toBe(false)
    // This computer's own path names its machine.
    expect(runtimeNodeMachines([desktop, old], (entry) => entry.id === 'old')[0]!.primary.id).toBe(
      'old'
    )
  })

  test('revoked and week-old paths may be forgotten; this computer and online paths never', () => {
    const at = { now: NOW, self: false, online: false }
    expect(forgettablePath(server, at)).toBe(true)
    expect(forgettablePath(old, at)).toBe(true)
    expect(forgettablePath(desktop, at)).toBe(false)
    expect(forgettablePath(old, { ...at, online: true })).toBe(false)
    expect(forgettablePath(server, { ...at, self: true })).toBe(false)
    expect(
      forgettablePath(
        node('edge', { lastSeenAt: ago(STALE_PATH_AFTER_MS - 1), lastProofAt: null }),
        at
      )
    ).toBe(false)
  })

  test('an SSH or direct row that reaches a paired node is that machine’s path', () => {
    const entries = [
      { id: 'ssh:box', aliases: ['ssh:box', 'device:desktop'], routes: [{ via: 'ssh' }] },
      { id: 'device:studio', aliases: ['device:studio'], routes: [{ via: 'account' }] },
      { id: 'direct:x', aliases: ['direct:x'], routes: [{ via: 'direct' }] },
    ]
    expect(linkedDirectoryEntries(entries, ['desktop', 'old']).map((entry) => entry.id)).toEqual([
      'ssh:box',
    ])
  })
})

describe('Your machines', () => {
  test('lists omarchy once with its paths, and forgets a revoked path after confirming', async () => {
    const forgotten: string[] = []
    let listed = [old, desktop, server, studio]
    const client = {
      listRuntimeNodes: async () => ({ nodes: listed }),
      forgetRuntimeNode: async (_workspaceId: string, id: string) => {
        forgotten.push(id)
        listed = listed.filter((entry) => entry.id !== id)
      },
    } as unknown as AgentHqApiClient
    const root = document.createElement('div')
    document.body.append(root)
    const dispose = render(
      () => (
        <AgentHqQueryProvider>
          <RuntimeNodesPane client={client} workspaceId="workspace-machines" />
        </AgentHqQueryProvider>
      ),
      root
    )
    try {
      await until(
        () => root.querySelectorAll('[data-slot="host-row"]').length === 2,
        'two machines'
      )
      const titles = [...root.querySelectorAll('[data-slot="host-row-title"]')].map(
        (title) => title.textContent
      )
      expect(titles).toEqual(['omarchy', 'studio'])
      const paths = root.querySelector('[aria-label="Ways into omarchy"]')!
      expect(paths.querySelectorAll('[data-machine-path]')).toHaveLength(3)
      expect(paths.textContent).toContain('ADEA Desktop v0.168.4')
      expect(paths.textContent).toContain('ADEA Server v0.162.0')
      expect(paths.textContent).toContain('ADEA Connect v0.142.0')
      expect(root.querySelector('[data-machine-match="name"]')?.textContent).toBe('Matched by name')
      // The machine is in use, so only its stale and revoked paths can be forgotten.
      expect(root.querySelector('[aria-label="Forget omarchy"]')).toBeNull()
      const forget = root.querySelector<HTMLButtonElement>(
        '[aria-label="Forget ADEA Server v0.162.0 on omarchy"]'
      )!
      forget.click()
      await until(
        () =>
          document.body.textContent?.includes('Forget ADEA Server v0.162.0 on omarchy?') === true,
        'confirm dialog'
      )
      expect(forgotten).toEqual([])
      const confirm = [...document.querySelectorAll('button')].find(
        (button) => button.textContent?.trim() === 'Forget' && !button.getAttribute('aria-label')
      )!
      confirm.click()
      await until(() => forgotten.length === 1, 'forget call')
      expect(forgotten).toEqual(['server'])
      await until(
        () =>
          root.querySelectorAll('[aria-label="Ways into omarchy"] [data-machine-path]').length ===
          2,
        'path removed'
      )
    } finally {
      dispose()
      root.remove()
    }
  })

  test('a machine whose every path is stale can be forgotten whole', async () => {
    const forgotten: string[] = []
    const lost = node('lost', {
      displayName: 'old-laptop',
      lastProofAt: ago(30 * DAY),
      lastSeenAt: ago(30 * DAY),
      machineKey: 'host:lost',
    })
    const lostServer = node('lost-server', {
      displayName: 'old-laptop',
      pairingState: 'revoked',
      machineKey: 'host:lost',
    })
    const client = {
      listRuntimeNodes: async () => ({ nodes: [lost, lostServer] }),
      forgetRuntimeNode: async (_workspaceId: string, id: string) => {
        forgotten.push(id)
      },
    } as unknown as AgentHqApiClient
    const root = document.createElement('div')
    document.body.append(root)
    const dispose = render(
      () => (
        <AgentHqQueryProvider>
          <RuntimeNodesPane client={client} workspaceId="workspace-stale" />
        </AgentHqQueryProvider>
      ),
      root
    )
    try {
      await until(() => Boolean(root.querySelector('[aria-label="Forget old-laptop"]')), 'Forget')
      root.querySelector<HTMLButtonElement>('[aria-label="Forget old-laptop"]')!.click()
      await until(
        () => document.body.textContent?.includes('It is revoked first') === true,
        'revoke-first copy'
      )
      const confirm = [...document.querySelectorAll('button')].find(
        (button) => button.textContent?.trim() === 'Forget' && !button.getAttribute('aria-label')
      )!
      confirm.click()
      await until(() => forgotten.length === 2, 'both paths forgotten')
      expect(forgotten).toEqual(['lost', 'lost-server'])
    } finally {
      dispose()
      root.remove()
    }
  })

  test('a Forget that stops half way shows the path that is left, not the one forgotten', async () => {
    let listed = [
      node('gone-app', { displayName: 'old-laptop', machineKey: 'host:gone' }),
      node('gone-server', { displayName: 'old-laptop', machineKey: 'host:gone' }),
      studio,
    ].map((entry) => (entry === studio ? entry : { ...entry, pairingState: 'revoked' as const }))
    const client = {
      listRuntimeNodes: async () => ({ nodes: listed }),
      forgetRuntimeNode: async (_workspaceId: string, id: string) => {
        if (id === 'gone-server') throw new Error('offline')
        listed = listed.filter((entry) => entry.id !== id)
      },
    } as unknown as AgentHqApiClient
    const root = document.createElement('div')
    document.body.append(root)
    const dispose = render(
      () => (
        <AgentHqQueryProvider>
          <RuntimeNodesPane client={client} workspaceId="workspace-half" />
        </AgentHqQueryProvider>
      ),
      root
    )
    try {
      await until(() => Boolean(root.querySelector('[aria-label="Forget old-laptop"]')), 'Forget')
      expect(root.querySelectorAll('[data-machine-path]')).toHaveLength(2)
      root.querySelector<HTMLButtonElement>('[aria-label="Forget old-laptop"]')!.click()
      await until(() => confirmForget() !== undefined, 'the confirmation')
      confirmForget()!.click()
      await until(() => listed.length === 2, 'the first path forgotten')
      await until(
        () =>
          root.querySelector('[aria-label="Forget old-laptop"]') !== null &&
          root.querySelectorAll('[data-machine-path]').length === 0,
        'the path that is left, alone'
      )
    } finally {
      dispose()
      root.remove()
    }
  })

  test('a list that did not load says so clear of the card’s edge', async () => {
    const client = {
      listRuntimeNodes: async () => {
        throw Object.assign(new Error('unavailable'), { status: 503 })
      },
    } as unknown as AgentHqApiClient
    const root = document.createElement('div')
    document.body.append(root)
    const dispose = render(
      () => (
        <AgentHqQueryProvider>
          <RuntimeNodesPane client={client} workspaceId="workspace-offline" />
        </AgentHqQueryProvider>
      ),
      root
    )
    const notice = () =>
      [...root.querySelectorAll('[role="status"]')].find(
        ({ textContent }) => textContent?.trim() === 'Host discovery unavailable.'
      )
    try {
      await until(() => notice() !== undefined, 'the notice')
      expect(notice()!.className).toMatch(/\bm-4\b/)
    } finally {
      dispose()
      root.remove()
    }
  })
})
