import './lead-payer-journey-harness.css'
import { AgentHqApiClient } from '@adea-ai/api-client'
import { AgentHqQueryProvider } from '@adea-ai/data'
import { createSignal, Show } from 'solid-js'
import { render } from '@solidjs/web'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Toaster } from '@adea-ai/ui/components/ui/toast'
import { LeadTurnModelChoices } from '../../../../packages/workspace-ui/src/lead-turn-model-choices'
import {
  createLeadModelRequestResolver,
  type LeadRequestedChoices,
} from '../../../../packages/workspace-ui/src/lead-model-request'
import { leadRequestedChoicesKey } from '../../../../packages/workspace-ui/src/request-id'
import { octyDefaultPayer } from '../../../../packages/workspace-ui/src/octy-payer'
import { MessageComposer } from '../../../../packages/workspace-ui/src/message-composer'
import { LeadTurnControls } from '../../../../packages/workspace-ui/src/lead-turn-controls'
import type { ApiLeadTurnStatus } from '@adea-ai/api-client'
import type {
  AgentHqModelConnectionsClient,
  ApiModelFundingView,
} from '@adea-ai/api-client/model-connections'

async function unscripted(): Promise<never> {
  throw new Error('Not scripted')
}

/** A content key that seals a body as its own bytes; Adea's scripted routes never open it. */
const scriptedContent = {
  seal: async (messageId: string, field: 'body' | 'prompt', text: string) => ({
    workspaceId: 'cp-fixture',
    messageId,
    field,
    ckv: 1,
    nonce: 'AAAAAAAAAAAAAAAA',
    ciphertext: btoa(text).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, ''),
  }),
  open: async (body: { ciphertext: string }) =>
    atob(body.ciphertext.replaceAll('-', '+').replaceAll('_', '/')),
} as unknown as Parameters<AgentHqApiClient['useMachineContent']>[1]

// Mounted behavior uses a scripted machine for model metadata and scripted HTTP for messages; CP
// and funding are not qualified here.
function Harness() {
  const [choices, setChoices] = createSignal<LeadRequestedChoices>({})
  const [draft, setDraft] = createSignal('Unsent lead question')
  const [saved, setSaved] = createSignal('')
  const [savedPayer, setSavedPayer] = createSignal('')
  const [posts, setPosts] = createSignal(0)
  const [resolves, setResolves] = createSignal(0)
  const [resolvedEfforts, setResolvedEfforts] = createSignal<string[]>([])
  const [starts, setStarts] = createSignal(0)
  const [startedSelectionRef, setStartedSelectionRef] = createSignal('')
  const [savedTurn, setSavedTurn] = createSignal(false)
  let admittedLeadSelectionRef: string | undefined
  const [turn, setTurn] = createSignal<ApiLeadTurnStatus>({
    schemaVersion: 'adea-lead-turn/v1',
    intentId: 'intent-fixture',
    messageId: 'message-fixture',
    state: 'blocked',
    availability: 'unavailable',
  })
  const [epoch, setEpoch] = createSignal(0)
  let ready = true
  let dropAcknowledgement = true
  const target = {
    location: 'local_device',
    harness: 'pi_durable',
    harnessVersion: '1.1.0',
    providerBinding: 'pi_durable_models',
  }
  // ?priced gives each model a price and speed, as a machine with a price table reports them.
  const priced = new URLSearchParams(location.search).has('priced')
  // ?payers lists account b as paid with ADEA credits, so two payers are on offer.
  const payers = new URLSearchParams(location.search).has('payers')
  // ?effort lets model-a run at four thinking levels, as Pi Durable reports a reasoning model.
  const effort = new URLSearchParams(location.search).has('effort')
  const costLatencyOf = (key: string) =>
    priced
      ? {
          costLatency:
            key === 'a'
              ? {
                  priceMicrosPerMillionTokens: 3_500_000,
                  latencyMs: 4_000,
                  latencySource: 'default',
                  qualityTier: 4,
                }
              : {
                  priceMicrosPerMillionTokens: 250_000,
                  latencyMs: 600,
                  latencySource: 'measured',
                  qualityTier: 2,
                },
        }
      : {}
  const client = new AgentHqApiClient({
    baseUrl: '/api',
    fetchImpl: async (_input, init) => {
      const payload = JSON.parse(String(init?.body))
      setPosts((value) => value + 1)
      setSaved(JSON.stringify(payload.requestedModelSelections ?? null))
      setSavedPayer(JSON.stringify(payload.requestedPayer ?? null))
      admittedLeadSelectionRef = payload.requestedModelSelections?.lead?.selectionRef
      setSavedTurn(true)
      if (dropAcknowledgement) {
        dropAcknowledgement = false
        throw new Error('Scripted lost acknowledgement')
      }
      return Response.json({
        message: { id: 'saved-message' },
        leadTurn: { intentId: 'saved-intent' },
      })
    },
  })
  // Model connections live on the workspace's machine; the fixture scripts what it answers.
  client.useMachineContent('fixture', scriptedContent)
  client.useMachineModelConnections('fixture', {
    listModelConnections: async () => ({
      availability: 'available',
      target,
      canManage: true,
      connections: ['a', 'b'].map((key) => ({
        connectionRef: `mconn_${key.repeat(32)}`,
        revision: 1,
        provider: 'scripted',
        accountRef: `account-${key}`,
        authKind: 'api_key',
        fundingSource: payers && key === 'b' ? 'hq_managed' : 'byo_api',
        status: 'active',
        models: [
          {
            providerModel: `model-${key}`,
            readiness: {
              ready,
              reasonCode: ready ? 'READY' : 'CONNECTION_REVOKED',
              remedy: null,
            },
            ...costLatencyOf(key),
            ...(effort && key === 'a' ? { thinkingLevels: ['off', 'low', 'medium', 'high'] } : {}),
          },
        ],
      })),
    }),
    resolveWorkspaceModelSelection: async (_workspaceId, input) => {
      setResolves((value) => value + 1)
      setResolvedEfforts((value) => [
        ...value,
        `${input.role}:${input.override?.thinkingLevel ?? 'default'}`,
      ])
      return {
        selection: {
          ...input.override,
          target,
          provider: 'scripted',
          authKind: 'api_key',
          fundingSource: 'byo_api',
          selectionRef: `msel_${(input.role === 'lead' ? 'a' : 'b').repeat(32)}`,
          selectionRevision: 1,
        },
      }
    },
    createModelConnection: unscripted,
    revokeModelConnection: unscripted,
    getWorkspaceModelDefaults: unscripted,
    setWorkspaceModelDefaults: unscripted,
    getModelSelectionFunding: unscripted,
  } as AgentHqModelConnectionsClient)
  const funding: Extract<ApiModelFundingView, { state: 'ready' }> = {
    schemaVersion: 'model-funding-display/v1',
    workspaceId: 'fixture',
    executionId: `exe_${'a'.repeat(26)}`,
    attemptId: `att_${'b'.repeat(26)}`,
    selectionRef: `msel_${'a'.repeat(32)}`,
    selectionRevision: 1,
    state: 'ready',
    provider: 'scripted',
    providerModel: 'model-a',
    accountRef: 'account-a',
    authKind: 'api_key',
    fundingSource: 'byo_api',
    fundingOwner: {
      ownerRef: 'payer:workspace',
      kind: 'workspace_account',
      displayName: 'Recorded workspace payer',
      revision: 1,
    },
    authorityRevision: 1,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  }
  client.getChannelLeadTurn = async () => ({ leadTurn: turn() })
  client.getLeadTurnStatus = async () => ({ leadTurn: turn() })
  client.getLeadTurnProgress = async () => ({ leadTurn: turn(), events: [], nextSequence: 0 })
  client.prepareLeadTurn = async () => {
    if (!admittedLeadSelectionRef)
      return { leadTurn: { ...turn(), state: 'blocked', reasonCode: 'SELECTION_CHANGED' } }
    const next = {
      ...turn(),
      state: 'prepared' as const,
      availability: 'available' as const,
      executionId: funding.executionId,
      attemptId: funding.attemptId,
      selectionRef: admittedLeadSelectionRef,
      selectionRevision: 1,
      preparationRef: `prep_${'c'.repeat(32)}`,
      preparationExpiresAt: funding.expiresAt,
    }
    setTurn(next)
    return { leadTurn: next }
  }
  client.getModelSelectionFunding = async (_workspaceId, binding) => ({
    funding:
      binding.selectionRef === admittedLeadSelectionRef
        ? { ...funding, selectionRef: binding.selectionRef }
        : {
            schemaVersion: funding.schemaVersion,
            workspaceId: funding.workspaceId,
            executionId: binding.executionId,
            attemptId: binding.attemptId,
            selectionRef: binding.selectionRef,
            selectionRevision: binding.selectionRevision,
            state: 'blocked' as const,
            reasonCode: 'SELECTION_CHANGED' as const,
          },
  })
  client.dispatchLeadTurn = async (_workspaceId, _intentId) => {
    if (turn().selectionRef !== admittedLeadSelectionRef)
      throw new Error('Dispatched selection differs from the admitted lead choice')
    setStartedSelectionRef(turn().selectionRef!)
    setStarts((v) => v + 1)
    const next = {
      ...turn(),
      state: 'running' as const,
      dispatchId: `dispatch_${'d'.repeat(32)}`,
      runtimeSessionId: `ses_${'e'.repeat(26)}`,
    }
    setTurn(next)
    return { leadTurn: next }
  }
  client.cancelLeadTurn = async () => ({ leadTurn: turn() })
  const requests = createLeadModelRequestResolver(client)
  return (
    <>
      <Button
        onClick={() => {
          ready = false
        }}
      >
        Revoke selected models
      </Button>
      <Button
        onClick={() => {
          setEpoch((value) => value + 1)
          setChoices({})
          requests.reset()
        }}
      >
        Invalidate audience
      </Button>
      <LeadTurnModelChoices
        client={client}
        workspaceId="fixture"
        choices={choices()}
        onChange={setChoices}
      />
      <MessageComposer
        agents={[]}
        artifacts={[]}
        channelId="lead-topic"
        draft={draft()}
        onDraftChange={setDraft}
        submissionContext={leadRequestedChoicesKey(choices())}
        onSubmit={async (submission) => {
          const version = epoch()
          const requestedModelSelections = await requests.resolve(
            'fixture',
            submission.idempotencyKey,
            choices(),
            () => epoch() === version
          )
          await client.createMessage('fixture', 'lead-topic', {
            ...submission,
            leadTurn: true,
            ...(requestedModelSelections ? { requestedModelSelections } : {}),
            // Who pays comes from Settings › Machines › Octy, as the conversation surface sends it.
            ...((choices().payer ?? octyDefaultPayer('fixture'))
              ? {
                  requestedPayer: {
                    fundingSource: (choices().payer ?? octyDefaultPayer('fixture'))!,
                  },
                }
              : {}),
          })
          return { clearDraft: false }
        }}
      />
      <Show when={savedTurn()}>
        <LeadTurnControls
          client={client}
          workspaceId="fixture"
          channelId="lead-topic"
          audienceEpoch={epoch()}
          onTimelineChange={() => {}}
        />
      </Show>
      <p aria-label="Lead starts">{starts()}</p>
      <p aria-label="Started selection ref">{startedSelectionRef()}</p>
      <p aria-label="Saved choices">{saved()}</p>
      <p aria-label="Saved payer">{savedPayer()}</p>
      <p aria-label="Message posts">{posts()}</p>
      <p aria-label="Selection resolutions">{resolves()}</p>
      <p aria-label="Resolved efforts">{resolvedEfforts().join(',')}</p>
      <Toaster />
    </>
  )
}
render(
  () => (
    <AgentHqQueryProvider>
      <Harness />
    </AgentHqQueryProvider>
  ),
  document.getElementById('harness-root')!
)
