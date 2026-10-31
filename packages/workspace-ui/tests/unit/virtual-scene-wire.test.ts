import { expect, test } from 'bun:test'
import { buildSceneGraph, layoutSceneGraph } from '@adea-ai/app-core/scene-graph'
import { parseHostSceneMessage } from '@adea-ai/spatial/sim-bridge'

import { sceneWireEntities } from '../../src/virtual-scene-wire'

const WS = 'ws-1'
const graph = buildSceneGraph({
  workspace: { id: WS, name: 'Home', scene: 'home' },
  runtime: 'online',
  agents: [
    {
      id: 'a-octy',
      workspaceId: WS,
      name: 'Octy',
      lifecycleState: 'active',
      isWorkspaceLead: true,
      characterRef: 'character:v1:octy',
      profile: { state: 'available' },
    },
    {
      id: 'a-writer',
      workspaceId: WS,
      name: 'Writer',
      lifecycleState: 'active',
      profile: { state: 'available' },
    },
  ],
  conversations: [
    {
      id: 'c-launch',
      workspaceId: WS,
      kind: 'group',
      title: 'Launch',
      lifecycleState: 'active',
      participants: [{ kind: 'agent', agentId: 'a-writer' }],
    },
  ],
  threads: [],
  turns: [
    {
      conversationId: 'c-launch',
      turn: { intentId: 'int-1', state: 'running', availability: 'available' },
    },
  ],
  childJobs: [
    {
      intentId: 'int-1',
      child: { delegationId: 'dlg-1', role: 'research', state: 'running', awaitingInput: false },
    },
  ],
  tasks: [],
})
const layout = layoutSceneGraph(graph)

test("the engine receives the map's own scene: areas, characters, markers and lead routes", () => {
  const entities = sceneWireEntities(graph, layout)
  expect(entities.map(({ id, kind }) => `${kind} ${id}`)).toEqual([
    'workspace workspace:ws-1',
    'agent agent:a-octy',
    'agent agent:a-writer',
    'area conversation:c-launch',
    'turn turn:int-1',
    'child_job child_job:dlg-1',
    'route route:turn:int-1',
  ])
  expect(entities.find(({ id }) => id === 'agent:a-octy')).toMatchObject({
    role: 'lead',
    characterRef: 'character:v1:octy',
    fallback: false,
    status: 'working',
    animation: 'work',
  })
  expect(entities.find(({ id }) => id === 'agent:a-writer')).toMatchObject({ fallback: true })
  expect(entities.at(-1)).toMatchObject({
    from: 'agent:a-octy',
    to: 'turn:int-1',
    lead: true,
  })
})

test('every wire entity passes the engine-side validator', () => {
  const parentWindow = {}
  const parsed = parseHostSceneMessage(
    {
      origin: 'https://app.adea.example',
      source: parentWindow,
      data: {
        channel: 'adea.agent-sim.bridge',
        version: 1,
        bridgeId: 'bridge-id-number-0001',
        type: 'host.scene.snapshot',
        payload: {
          sceneVersion: 1,
          workspaceId: WS,
          revision: 1,
          part: 1,
          parts: 1,
          entities: structuredClone(sceneWireEntities(graph, layout)),
        },
      },
    },
    {
      parentOrigin: 'https://app.adea.example',
      parentWindow,
      bridgeId: 'bridge-id-number-0001',
    }
  )
  expect(parsed.ok).toBe(true)
})
