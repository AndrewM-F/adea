import { afterAll, expect, test } from 'bun:test'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { AgentHqQueryProvider } = await import('@adea-ai/data/provider')
const { default: RuntimeNodesPane } = await import('../../src/runtime-nodes-pane')
const { until } = await import('./until')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

test('Machines shows only the active workspace’s unexpired approval code', async () => {
  const client = {
    listRuntimeNodes: async () => ({ nodes: [], nextCursor: null }),
  } as unknown as AgentHqApiClient
  const [workspaceId, selectWorkspace] = createSignal('workspace-a')
  const reads: string[] = []
  const root = document.createElement('div')
  document.body.append(root)
  const text = () => root.textContent ?? ''
  const dispose = render(
    () => (
      <AgentHqQueryProvider>
        <RuntimeNodesPane
          client={client}
          workspaceId={workspaceId()}
          pendingEnrollment={async (id) => {
            reads.push(id)
            if (id === 'workspace-a')
              return { code: 'AAAA-BBBB', expiresAt: new Date(Date.now() + 300_000).toISOString() }
            if (id === 'workspace-b')
              return { code: 'CCCC-DDDD', expiresAt: new Date(Date.now() - 100).toISOString() }
            return null
          }}
        />
      </AgentHqQueryProvider>
    ),
    root
  )
  try {
    await until(() => text().includes('AAAA-BBBB'), 'pending approval code', 3_000)
    expect(text()).toContain('Waiting for approval')

    selectWorkspace('workspace-b')
    await until(
      () => text().includes('Code expired, asking again'),
      'expired approval notice',
      3_000
    )
    expect(text()).not.toContain('AAAA-BBBB')
    expect(text()).not.toContain('CCCC-DDDD')

    selectWorkspace('workspace-c')
    await until(() => reads.includes('workspace-c'), 'workspace-scoped read', 3_000)
    expect(text()).not.toContain('Code expired, asking again')
    expect(reads).toEqual(['workspace-a', 'workspace-b', 'workspace-c'])
  } finally {
    dispose()
    root.remove()
  }
})

test('Machines hides a denied code and waits for a scoped retry', async () => {
  const client = { listRuntimeNodes: async () => ({ nodes: [] }) } as unknown as AgentHqApiClient
  const retries: string[] = []
  const expiresAt = new Date(Date.now() + 300_000).toISOString()
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(
    () => (
      <AgentHqQueryProvider>
        <RuntimeNodesPane
          client={client}
          workspaceId="workspace-denied"
          pendingEnrollment={async () =>
            retries.length
              ? { code: 'CCCC-DDDD', expiresAt }
              : { code: 'AAAA-BBBB', expiresAt, denied: true }
          }
          retryEnrollment={async (id) => {
            retries.push(id)
            return true
          }}
        />
      </AgentHqQueryProvider>
    ),
    root
  )
  try {
    const text = () => root.textContent ?? ''
    await until(
      () => text().includes('Denied on another of your devices'),
      'explicit denial',
      3_000
    )
    expect(text()).not.toContain('AAAA-BBBB')
    const retry = [...root.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === 'Retry'
    )
    expect(retry).toBeDefined()
    retry?.click()
    await until(() => text().includes('CCCC-DDDD'), 'fresh pending code', 3_000)
    expect(retries).toEqual(['workspace-denied'])
    expect(text()).not.toContain('Denied on another of your devices')
  } finally {
    dispose()
    root.remove()
  }
})

test('the first machine asks once who manages devices, every machine checked, one Confirm', async () => {
  const client = {
    listRuntimeNodes: async () => ({
      nodes: [
        {
          id: 'node-laptop',
          controlPlaneRuntimeNodeRefId: 'rnr_laptop',
          displayName: 'Laptop',
          platform: 'darwin',
          softwareVersion: '0.146.0',
          pairingState: 'paired',
          lastSeenAt: null,
        },
        {
          id: 'node-old',
          controlPlaneRuntimeNodeRefId: 'rnr_old',
          displayName: 'Old box',
          platform: 'linux',
          softwareVersion: '0.144.1',
          pairingState: 'paired',
          lastSeenAt: null,
        },
      ],
    }),
  } as unknown as AgentHqApiClient
  let outdated = [{ deviceId: 'rnr_old', displayName: 'Old box', softwareVersion: '0.144.1' }]
  const chosen: string[][] = []
  const root = document.createElement('div')
  document.body.append(root)
  const text = () => root.textContent ?? ''
  const confirm = () =>
    [...root.querySelectorAll('button')].find((button) => button.textContent === 'Confirm')
  const mountPane = () =>
    render(
      () => (
        <AgentHqQueryProvider>
          <RuntimeNodesPane
            client={client}
            workspaceId="workspace-genesis"
            managerChoice={async () => ({
              candidates: [
                { deviceId: 'rnr_laptop', approvedAt: '2026-12-02T10:00:00.000Z' },
                { deviceId: 'rnr_old', approvedAt: '2026-12-02T10:00:00.000Z' },
              ],
              outdated,
            })}
            chooseManagers={async (_workspaceId, deviceIds) => {
              chosen.push([...deviceIds])
              return 'done'
            }}
          />
        </AgentHqQueryProvider>
      ),
      root
    )
  let dispose = mountPane()
  try {
    await until(() => text().includes('Who manages devices'), 'manager choice', 3_000)
    await until(() => text().includes('Laptop'), 'machine names', 3_000)
    // A machine on an older version is named, and the choice waits for it.
    expect(text()).toContain('Update ADEA on these machines first: Old box (v0.144.1).')
    expect(confirm()!.disabled).toBe(true)
    dispose()
    outdated = []
    dispose = mountPane()
    await until(() => text().includes('Who manages devices'), 'manager choice again', 3_000)
    const boxes = [...root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
    expect(boxes.map((box) => box.checked)).toEqual([true, true])
    boxes[1]!.click()
    await until(() => !boxes[1]!.checked, 'unchecked', 3_000)
    await new Promise((resolve) => setTimeout(resolve, 0))
    confirm()!.click()
    await until(() => chosen.length === 1, 'choice sent', 3_000)
    expect(chosen).toEqual([['rnr_laptop']])
    await until(() => !text().includes('Who manages devices'), 'card closes', 3_000)
  } finally {
    dispose()
    root.remove()
  }
})
