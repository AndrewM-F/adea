import { describe, it } from 'bun:test'
import assert from 'node:assert/strict'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

import { remoteApprovals, sortWorkspaceStatuses, workspaceTurns } from '../src/lib/remote-approvals'

const DIGEST = `sha256:${'a'.repeat(64)}`

function requested(requestId: string, prompt = `Run ${requestId}`): RuntimeEvent {
  return {
    kind: 'approval.requested',
    payload: {
      requestId,
      prompt,
      effectDigest: DIGEST,
      eligibility: { eligible: true, command: 'pi-durable.lead.approval-answer' },
    },
  } as unknown as RuntimeEvent
}

function resolved(requestId: string): RuntimeEvent {
  return { kind: 'approval.resolved', payload: { requestId } } as unknown as RuntimeEvent
}

const workspace = { id: 'wsp_1', name: 'Home' }
const channel = { id: 'chn_1', title: 'Launch' }

describe('remoteApprovals', () => {
  it('lists each waiting effect with where it runs', () => {
    const approvals = remoteApprovals([
      { workspace, channel, dispatchId: 'dsp_1', events: [requested('apr_1'), requested('apr_2')] },
    ])
    assert.deepEqual(approvals, [
      {
        workspaceId: 'wsp_1',
        workspaceName: 'Home',
        channelId: 'chn_1',
        channelTitle: 'Launch',
        dispatchId: 'dsp_1',
        approvalId: 'apr_1',
        prompt: 'Run apr_1',
        effectDigest: DIGEST,
      },
      {
        workspaceId: 'wsp_1',
        workspaceName: 'Home',
        channelId: 'chn_1',
        channelTitle: 'Launch',
        dispatchId: 'dsp_1',
        approvalId: 'apr_2',
        prompt: 'Run apr_2',
        effectDigest: DIGEST,
      },
    ])
  })

  it('names the machine a machine change is for', () => {
    const event = requested('apr_1', 'Commit changes on a machine: "fix"')
    Object.assign(event.payload as object, {
      standingRule: {
        tool: 'octy-machines',
        action: 'dev.git.commit',
        scope: 'machine:node_ab12',
        label: 'Commit changes on this machine',
        short: 'commit changes here',
      },
    })
    const turn = { workspace, channel, dispatchId: 'dsp_1', events: [event] }
    const machineNames = new Map([['node_ab12', 'Studio Mac']])
    assert.equal(
      remoteApprovals([{ ...turn, machineNames }])[0]!.prompt,
      'Commit changes on Studio Mac: "fix"'
    )
    assert.equal(remoteApprovals([turn])[0]!.prompt, 'Commit changes on a machine: "fix"')
  })

  it('leaves out settled effects and repeats of the same turn', () => {
    const turn = { workspace, channel, dispatchId: 'dsp_1' }
    const approvals = remoteApprovals([
      { ...turn, events: [requested('apr_1'), resolved('apr_1'), requested('apr_2')] },
      { ...turn, events: [requested('apr_2')] },
    ])
    assert.deepEqual(
      approvals.map((approval) => approval.approvalId),
      ['apr_2']
    )
  })

  it('keeps the same approval id from different turns apart', () => {
    const approvals = remoteApprovals([
      { workspace, channel, dispatchId: 'dsp_1', events: [requested('apr_1')] },
      { workspace, channel, dispatchId: 'dsp_2', events: [requested('apr_1')] },
    ])
    assert.equal(approvals.length, 2)
  })
})

// The machine lets a request run out by moving its turn on: it sends no `approval.expired`.
const waiting = async (machine: () => Promise<unknown>) => {
  const { turns } = await workspaceTurns(workspace, {
    listChannels: async () => [{ ...channel, lifecycleState: 'active' }],
    getChannelLeadTurns: async () => ({
      leadTurns: [{ intentId: 'int_1', dispatchId: 'dsp_1', messageId: 'm', state: 'running' }],
    }),
    getLeadTurnStatus: machine,
    leadTurnEvents: () => ({
      events: async () => ({ events: [requested('apr_1')], nextSeq: 1, complete: true }),
    }),
  } as never)
  return remoteApprovals(turns).map((approval) => approval.approvalId)
}

describe('workspaceTurns', () => {
  it('asks only while the machine says the turn waits', async () => {
    assert.deepEqual(await waiting(async () => ({ leadTurn: { state: 'awaiting_input' } })), [
      'apr_1',
    ])
    assert.deepEqual(await waiting(async () => ({ leadTurn: { state: 'running' } })), [])
    assert.deepEqual(await waiting(async () => ({ leadTurn: { state: 'timed_out' } })), [])
  })

  it('still asks when that status cannot be read', async () => {
    assert.deepEqual(await waiting(async () => Promise.reject(new Error('busy'))), ['apr_1'])
  })
})

const status = (workspaceName: string, isPersonal = false) => ({
  workspaceId: workspaceName,
  workspaceName,
  isPersonal,
  access: 'needs_approval' as const,
})

describe('sortWorkspaceStatuses', () => {
  it('puts the personal workspace first, then the rest by name', () => {
    assert.deepEqual(
      sortWorkspaceStatuses([status('Zed'), status('Acme'), status('Home', true)]).map(
        (entry) => entry.workspaceName
      ),
      ['Home', 'Acme', 'Zed']
    )
  })
})
