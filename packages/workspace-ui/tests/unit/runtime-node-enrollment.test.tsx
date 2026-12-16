import { afterAll, expect, test } from 'bun:test'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { AgentHqQueryProvider } = await import('@adea-ai/data/provider')
const { default: RuntimeNodesPane } = await import('../../src/runtime-nodes-pane')
const { until } = await import('./until')
const { recordedTitles } = await import('./toast-recorder')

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
      () => text().includes('Denied on another of your machines'),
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
    expect(text()).not.toContain('Denied on another of your machines')
  } finally {
    dispose()
    root.remove()
  }
})

test('the first machine asks once who manages machines, every machine checked, one Confirm', async () => {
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
    await until(() => text().includes('Who manages machines'), 'manager choice', 3_000)
    await until(() => text().includes('Laptop'), 'machine names', 3_000)
    // A machine on an older version carries its badge, and the choice waits for it.
    const oldTile = () => root.querySelector('[data-manager-candidate="rnr_old"]')
    expect(oldTile()?.textContent).toContain('Update first')
    expect(oldTile()?.textContent).toContain('linux · v0.144.1')
    expect(root.querySelector('[data-manager-candidate="rnr_laptop"]')?.textContent).not.toContain(
      'Update first'
    )
    expect(text()).toContain('Update ADEA on the marked machines, or uncheck them.')
    expect(confirm()!.disabled).toBe(true)
    // Unchecking it lets the rest go ahead.
    oldTile()!.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click()
    await until(() => confirm()!.disabled === false, 'outdated machine unchecked', 3_000)
    expect(text()).toContain('1 of 2 will manage machines with this one.')
    dispose()
    outdated = []
    dispose = mountPane()
    await until(() => text().includes('Who manages machines'), 'manager choice again', 3_000)
    const boxes = [...root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
    expect(boxes.map((box) => box.checked)).toEqual([true, true])
    boxes[1]!.click()
    await until(() => !boxes[1]!.checked, 'unchecked', 3_000)
    await new Promise((resolve) => setTimeout(resolve, 0))
    confirm()!.click()
    await until(() => chosen.length === 1, 'choice sent', 3_000)
    expect(chosen).toEqual([['rnr_laptop']])
    await until(() => !text().includes('Who manages machines'), 'card closes', 3_000)
  } finally {
    dispose()
    root.remove()
  }
})

test('with every approver offline, the waiting machine offers its recovery key', async () => {
  const client = { listRuntimeNodes: async () => ({ nodes: [] }) } as unknown as AgentHqApiClient
  const used: Array<[string, string]> = []
  let approved = false
  const expiresAt = new Date(Date.now() + 300_000).toISOString()
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(
    () => (
      <AgentHqQueryProvider>
        <RuntimeNodesPane
          client={client}
          workspaceId="workspace-offline"
          pendingEnrollment={async () =>
            approved
              ? null
              : {
                  code: 'AAAA-BBBB',
                  expiresAt,
                  approvers: [
                    {
                      deviceId: 'rnr_mac',
                      name: 'AMF-MB-PRO',
                      online: false,
                      lastSeenAt: new Date(Date.now() - 7 * 3_600_000).toISOString(),
                    },
                  ],
                }
          }
          useRecoveryKey={async (id, code) => {
            used.push([id, code])
            if (code === 'wrong') return 'no_match'
            approved = true
            return 'approved'
          }}
        />
      </AgentHqQueryProvider>
    ),
    root
  )
  try {
    const text = () => root.textContent ?? ''
    await until(() => text().includes('AMF-MB-PRO is offline'), 'offline approver line', 3_000)
    expect(text()).toContain('(seen 7 h ago)')
    expect(text()).toContain('Or use your recovery key.')
    expect(root.querySelector('input[aria-label="Recovery key"]')).not.toBeNull()
    const submit = async (value: string) => {
      const field = root.querySelector<HTMLInputElement>('input[aria-label="Recovery key"]')!
      field.value = value
      field.dispatchEvent(new Event('input', { bubbles: true }))
      // Typing and pressing Enter are separate tasks; the draft settles in between.
      await new Promise((resolve) => setTimeout(resolve, 0))
      field.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    }
    await submit('wrong')
    await until(
      () =>
        recordedTitles().includes(
          'That recovery key does not match this workspace, or it was replaced.'
        ),
      'no match toast',
      3_000
    )
    expect(text()).not.toContain('does not match this workspace')
    await submit('ABCD-EFGH')
    await until(() => !text().includes('Waiting for approval'), 'approved machine', 3_000)
    expect(used).toEqual([
      ['workspace-offline', 'wrong'],
      ['workspace-offline', 'ABCD-EFGH'],
    ])
  } finally {
    dispose()
    root.remove()
  }
})

test('a manager machine makes a recovery key and sees its code once', async () => {
  const client = { listRuntimeNodes: async () => ({ nodes: [] }) } as unknown as AgentHqApiClient
  let present = false
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(
    () => (
      <AgentHqQueryProvider>
        <RuntimeNodesPane
          client={client}
          workspaceId="workspace-manager"
          pendingEnrollment={async () => null}
          recoveryKeyStatus={async () => ({ present, canCreate: true })}
          createRecoveryKey={async () => {
            present = true
            return { code: '7Q4K-M2XD-9HTA-0000-1111-2222-3333-4444' }
          }}
        />
      </AgentHqQueryProvider>
    ),
    root
  )
  try {
    const text = () => root.textContent ?? ''
    const button = (label: string) =>
      [...root.querySelectorAll('button')].find((item) => item.textContent?.trim() === label)
    await until(() => text().includes('No recovery key'), 'recovery key row', 3_000)
    button('Create')!.click()
    await until(() => text().includes('Save this key now'), 'shown code', 3_000)
    expect(text()).toContain('7Q4K-M2XD-9HTA-0000-1111-2222-3333-4444')
    button('Done')!.click()
    await until(() => text().includes('Saved'), 'saved state', 3_000)
    expect(text()).not.toContain('7Q4K-M2XD-9HTA')
    expect(button('Replace')).toBeDefined()
  } finally {
    dispose()
    root.remove()
  }
})
