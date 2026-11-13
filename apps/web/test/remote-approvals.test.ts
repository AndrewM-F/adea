import { describe, it } from 'bun:test'
import assert from 'node:assert/strict'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

import { remoteApprovals, sortWorkspaceStatuses } from '../src/lib/remote-approvals'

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
