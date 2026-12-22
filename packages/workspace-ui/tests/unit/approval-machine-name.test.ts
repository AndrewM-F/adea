import { expect, test } from 'bun:test'

import {
  approvalMachineId,
  nameApprovalEvents,
  nameApprovalMachines,
  readMachineNames,
} from '../../src/approval-machine-name'

const proposal = {
  tool: 'octy-machines',
  action: 'peer.terminal.write',
  scope: 'machine:node_ab12',
  label: 'Type into a terminal on this machine',
  short: 'type into a terminal here',
}
const typing = (text: string) => ({
  prompt: `Type into a terminal on a machine: ${JSON.stringify(text)}`,
  proposal,
})
const names = new Map([['node_ab12', 'Studio Mac']])
const prompts = (...input: Parameters<typeof nameApprovalMachines>) =>
  nameApprovalMachines(...input).map((approval) => approval.prompt)

test('a machine change names the machine its rule is scoped to', () => {
  expect(approvalMachineId(typing('ls'))).toBe('node_ab12')
  expect(prompts([typing('git push\n')], names)).toEqual([
    'Type into a terminal on Studio Mac: "git push\\n"',
  ])
})

test('what Octy would type never names the machine and is never changed', () => {
  expect(prompts([typing('echo on a machine: Build server')], names)).toEqual([
    'Type into a terminal on Studio Mac: "echo on a machine: Build server"',
  ])
  // A prompt that does not start with the host's own words is left alone.
  const other = { prompt: 'Say hi on a machine', proposal }
  expect(prompts([other], names)).toEqual(['Say hi on a machine'])
})

test('the generic words stay when no name is known', () => {
  const generic = 'Type into a terminal on a machine: "ls"'
  expect(prompts([typing('ls')], new Map())).toEqual([generic])
  expect(prompts([typing('ls')], new Map([['node_other', 'Laptop']]))).toEqual([generic])
})

test('an approval that is not a machine change is untouched', () => {
  const push = {
    prompt: 'Push on a machine',
    proposal: { ...proposal, tool: 'gitlab', scope: 'project:adea', label: 'Push on this machine' },
  }
  const plain = { prompt: 'Push the release tag' }
  expect(approvalMachineId(push)).toBeUndefined()
  expect(approvalMachineId(plain)).toBeUndefined()
  expect(nameApprovalMachines([push, plain], names)).toEqual([push, plain])
})

test('a turn’s events name the machine once its name is known', () => {
  const event = {
    kind: 'approval.requested',
    seq: '1',
    payload: { requestId: 'ap1', prompt: typing('ls').prompt, standingRule: proposal },
  } as never
  const text = { kind: 'assistant.delta', seq: '2', payload: { text: 'on a machine' } } as never
  const events = [event, text]
  expect(nameApprovalEvents(events, new Map())).toBe(events)
  expect(nameApprovalEvents([text], names)).toEqual([text])
  const named = nameApprovalEvents(events, names)
  expect(named[0]!.payload).toMatchObject({
    requestId: 'ap1',
    prompt: 'Type into a terminal on Studio Mac: "ls"',
  })
  expect(named[1]).toBe(text)
})

const node = (ref: string | null, displayName: string, pairingState = 'paired') => ({
  controlPlaneRuntimeNodeRefId: ref,
  displayName,
  pairingState,
})

test('names come from the paired machines, one line each', async () => {
  const read = await readMachineNames(
    {
      listRuntimeNodes: async () =>
        ({
          nodes: [
            node('Node_AB12', ' Studio\n Mac '),
            node('node_old', 'Old laptop', 'revoked'),
            node(null, 'Not on the relay'),
            node('node_blank', '  '),
            node('node_long', 'x'.repeat(100)),
          ],
        }) as never,
    },
    'w'
  )
  expect([...read]).toEqual([
    ['node_ab12', 'Studio Mac'],
    ['node_long', `${'x'.repeat(63)}…`],
  ])
})

test('machines that cannot be read are no names', async () => {
  const failing = {
    listRuntimeNodes: async () => {
      throw new Error('offline')
    },
  }
  expect((await readMachineNames(failing, 'w')).size).toBe(0)
  expect((await readMachineNames({}, 'w')).size).toBe(0)
})
