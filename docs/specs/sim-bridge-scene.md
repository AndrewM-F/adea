# Spec: Agent Sim bridge scene channel

How Adea feeds the workspace scene that Virtual view draws to the hosted Agent Sim engine, and what
the engine reports back. This page is the contract for `packages/spatial/src/sim-bridge/scene.ts`
(the wire types, validators and the host feed), the scene routing in
`packages/workspace-ui/src/hosted-agent-sim-controller.ts` and `hosted-agent-sim.tsx`, and the wire
mapping in `packages/workspace-ui/src/virtual-scene-wire.ts`. The engine side lives in the private
Agent Sim repository and implements the frame half described here.

**Changelog discipline:** a change to the behaviour described here lands in the same commit as the
update to this page (see [CONTRIBUTING.md](../../.github/CONTRIBUTING.md)).

## Purpose and boundary

Virtual view is an abstraction of Agent view. The scene is built from Agent view's own reads into
the `@adea-ai/app-core/scene-graph` graph (#23), laid out by `layoutSceneGraph`, and drawn by the
workspace map. The scene channel sends that same graph and layout to the engine so it can render the
workspace in 3D. It sends nothing else:

- The engine renders the scene and never changes product state. No frame message writes to the
  scene, a conversation, a turn or an agent. Acting on what the scene shows goes through Adea's own
  UI (Agent view), never through the bridge.
- No message carries message text, credentials, tokens, keys or content references. Labels are
  display names and titles, at most 200 characters.
- The channel shares the bridge envelope and its checks: the exact frame origin on the allowlist,
  the exact frame window, the per-mount `bridgeId`, and `version: 1` of the bridge. Scene messages
  have their own size budget (below) because a scene is larger than the 2 KiB control messages.
- The feed starts only after the frame reported `frame.state: running` for the current attempt, and
  ends with the attempt (navigation, dispose, workspace change, reload). A new attempt starts again
  from a full snapshot.

## Versioning

Two version numbers apply. The bridge envelope `version` stays `1`. The scene payload carries
`sceneVersion: 1`. An engine that does not support a host's `sceneVersion` answers
`frame.scene.nack` with `version_unsupported`, and the host stops the feed for that attempt. A future
scene version adds a new value; the host never sends a version the engine has not acknowledged
before in that attempt, so version 2 will need a capability exchange (out of scope for v1).

## Wire entity

Every scene object is one entity, keyed by the scene graph's stable id. The same backend object has
the same id across reloads, replays and partial loads, and no id depends on a display name, an array
index or a runtime session.

```ts
type SimSceneEntity = {
  id: string // ^[a-z_]+:[A-Za-z0-9_.:-]{1,160}$, e.g. "agent:a_01", "conversation:c_01",
  //            "turn:int_01", "child_job:dlg_01", "route:turn:int_01"
  kind: 'workspace' | 'area' | 'agent' | 'turn' | 'child_job' | 'route'
  parentId?: string // the containing entity; absent only for the workspace
  label: string // <= 200 chars
  status:
    | 'error'
    | 'awaiting_input'
    | 'working'
    | 'queued'
    | 'offline'
    | 'unavailable'
    | 'idle'
    | 'completed'
    | 'cancelled'
    | 'archived'
  animation: 'rest' | 'work' | 'wait' | 'alert' | 'celebrate' | 'sleep'
  tone: 'neutral' | 'active' | 'attention' | 'danger' | 'success' | 'muted'
  rect?: { x: number; y: number; width: number; height: number } // workspace and areas
  at?: { x: number; y: number } // agents, turns, child jobs
  role?: 'lead' | 'agent' // agents
  characterRef?: string // agents; printable ASCII, <= 512
  fallback?: boolean // agents; true: no character, use the explicit default character
  from?: string // routes: the agent entity
  to?: string // routes: the turn entity
  lead?: boolean // routes: the workspace lead runs it
}
```

What each kind stands for:

| Kind        | Source                                                              | Engine renders                                                            |
| ----------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `workspace` | the workspace; its `rect` is the commons                            | the commons, where the workspace lead (Octy) stands                       |
| `area`      | an Agent view sidebar conversation (1:1 or group), in sidebar order | a room or zone                                                            |
| `agent`     | a durable agent; `role: 'lead'` for the workspace lead              | a character from `characterRef`, or the default character when `fallback` |
| `turn`      | a lead turn in a conversation, newest first, at most 6 per area     | a marker or activity in the area                                          |
| `child_job` | a job a lead turn delegated                                         | a small satellite near its turn                                           |
| `route`     | the agent running a live, waiting or failed turn, to that turn      | the lead's coordination line                                              |

`status`, `animation` and `tone` come from the versioned presentation mapping
(`SCENE_PRESENTATION_VERSION = 1`, #26). The engine animates from `animation` only. It must not infer
anything from raw lead-turn, child-job or runtime states, which it never receives. `working` should
read as gentle motion and `awaiting_input` as a static, visible badge. Under
`prefers-reduced-motion`, the engine removes looping motion.

Coordinates are map units. The map's areas are 240 x 150 units on a grid with 24-unit gaps. The
engine may scale and lay its world out from them, but keeps relative placement, so an area's
characters and markers stay inside it. Positions are presentation only. A changed position of the
same id is a move, never a new object.

## Host to frame

### `host.scene.snapshot`

The whole scene, split into parts bounded by both 200 entities and 64 KiB of UTF-8 JSON, including the bridge envelope. Long labels or character references therefore produce smaller parts.

```json
{
  "channel": "adea.agent-sim.bridge",
  "version": 1,
  "bridgeId": "<per-mount id>",
  "type": "host.scene.snapshot",
  "payload": {
    "sceneVersion": 1,
    "workspaceId": "ws_01",
    "revision": 1,
    "part": 1,
    "parts": 3,
    "entities": [{ "id": "workspace:ws_01", "kind": "workspace", "...": "..." }]
  }
}
```

The engine collects every part of a revision. When the last part arrives, it replaces its scene with
the union and acknowledges `revision`. Parts of an older revision are discarded when a newer
revision's part arrives.

### `host.scene.diff`

The change from the revision the engine last acknowledged to the newest state.

```json
{
  "type": "host.scene.diff",
  "payload": {
    "sceneVersion": 1,
    "workspaceId": "ws_01",
    "baseRevision": 4,
    "revision": 5,
    "upserts": [{ "id": "turn:int_09", "kind": "turn", "...": "..." }],
    "removes": ["child_job:dlg_03"]
  }
}
```

The engine applies a diff only when `baseRevision` equals its current revision. Upserts replace the
whole entity with that id (create when new, update in place otherwise). Removes dispose the entity
and everything it holds (meshes, mixers, listeners, loaded assets). On any other base it answers
`revision_gap` and changes nothing.

Revisions increase strictly within an attempt but may skip numbers. A diff never has more than 200
upserts or 200 removes and must fit the 64 KiB UTF-8 envelope budget; a larger change is sent as a
byte-budgeted snapshot. The engine enforces the 5,000-entity limit while collecting snapshot parts,
not only when the final part arrives.

### Limits

| Limit                                              | Value                                                    |
| -------------------------------------------------- | -------------------------------------------------------- |
| Encoded message (`JSON.stringify` of the envelope) | 64 KiB (`MAX_SCENE_MESSAGE_BYTES`)                       |
| Entities per message                               | 200 (`MAX_SCENE_ENTITIES_PER_MESSAGE`)                   |
| Entities per scene                                 | 5,000 (`MAX_SCENE_ENTITIES`); parts per snapshot ≤ 5,000 |
| Label                                              | 200 characters                                           |
| `characterRef`                                     | 512 printable ASCII characters                           |
| Coordinates                                        | finite, absolute value ≤ 1,000,000                       |

`parseHostSceneMessage` (exported for the engine) enforces all of them and refuses unknown keys, so a
`token` field, an extra property or an accessor can never be carried through.

## Frame to host

These are control-sized messages and use the normal bridge parser (`parseFrameMessage`).

| Type               | Payload                             | Meaning                                                              |
| ------------------ | ----------------------------------- | -------------------------------------------------------------------- |
| `frame.scene.ack`  | `{ revision }`                      | The engine applied `revision` (every part of a snapshot, or a diff). |
| `frame.scene.nack` | `{ revision, code, retryAfterMs? }` | The engine refused `revision` and changed nothing.                   |
| `frame.scene.perf` | see Measurements                    | What the engine measured.                                            |

`code` is one of:

| Code                  | When                                                               | Host does                                                                                             |
| --------------------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| `revision_gap`        | a diff's base is not the engine's revision                         | resend a full snapshot (after backoff)                                                                |
| `invalid`             | a message failed `parseHostSceneMessage`                           | resend a full snapshot (after backoff)                                                                |
| `too_large`           | a message is over budget                                           | resend a full snapshot (after backoff)                                                                |
| `busy`                | the engine cannot take a revision now (loading assets, tab hidden) | wait `retryAfterMs` (clamped to 0.1–10 s, 0.5 s when absent), then resend from the acknowledged state |
| `version_unsupported` | `sceneVersion` is not supported                                    | stop the feed for this attempt                                                                        |

Only `busy` may carry `retryAfterMs`.

## Flow control and recovery

- One revision is in flight at a time. While it is unacknowledged, newer scene states coalesce: the
  host keeps only the newest state and, after the ack, sends one diff from the acknowledged state to
  it. The engine therefore never needs to queue.
- An ack or nack that names any revision other than the one in flight is ignored (counted as
  `ignoredAcks`). A late ack from an earlier revision can never move the acknowledged state.
- No answer within 5 s (`ackTimeoutMs`, clamped to 0.25–60 s) drops the in-flight revision and
  resends a full snapshot after backoff.
- Backoff is 0.5 s, doubling to at most 30 s, and resets on the next ack.
- A host whose post fails (the frame window is gone) drops the revision and retries the same way.
  The feed ends with the attempt.
- The feed caps its desired scene at 5,000 entities before diffing or recording acknowledgements,
  so it never treats an entity omitted from the transmitted snapshot as acknowledged.
- An unchanged scene sends nothing.

Host feed states (`SimSceneFeed.stats().state`): `idle`, `sending`, `synced`, `backing_off`,
`stopped` (`version_unsupported`), `disposed`.

## Measurements (#27)

The engine reports `frame.scene.perf` at most once every 5 s while the scene is visible, and once
after the first snapshot is drawn:

```ts
type SimScenePerf = {
  revision: number // the revision on screen
  sampleWindowMs: number
  frames: number
  frameP50Ms: number
  frameP95Ms: number
  frameMaxMs: number
  longFrames: number // frames over 50 ms in the window
  loadMs: number // first snapshot part received -> first frame drawn with it
  applyMs: number // time to apply the last revision
  entities: number
  heapBytes?: number // performance.memory.usedJSHeapSize where exposed
  gpuBytes?: number // the renderer's own geometry + texture estimate
}
```

Every number is finite and non-negative. The host validates the message and hands it to
`onScenePerf`. It is not stored server-side by this channel. The engine's full
`ScenePerformanceReport` stays in the page (`__ADEA_SCENE_PERF__`); Adea sends no performance
telemetry anywhere (docs/privacy.md).

Budgets the engine is held to (initial, to be confirmed on the reference Mac and on a lower-end
device):

| Measure                                       | Budget                                                                         |
| --------------------------------------------- | ------------------------------------------------------------------------------ |
| `frameP95Ms` at 200 conversations / 60 agents | ≤ 16.7 ms on the reference machine, ≤ 33 ms on the lower-end target            |
| `loadMs` for that scene                       | ≤ 2 s on the reference machine                                                 |
| `applyMs` for a one-entity diff               | ≤ 4 ms                                                                         |
| Resources after 10 workspace switches         | equal to the current scene, no growth (meshes, mixers, listeners, object URLs) |

The host-side budgets (graph, layout, diff) are enforced in
`packages/app-core/test/scene-performance.test.ts` and recorded in `PERF.md`.

## Engine checklist (frame side)

1. The frame glue (`apps/web/src/lib/sim-frame.ts`) does this part. Once `frame.state: running`
   is posted, it validates `host.scene.*` with
   `parseHostSceneMessage(event, { parentOrigin, parentWindow, bridgeId })` and hands the message
   to the engine's mount handle (`scene.receive`). It answers a refused message from the embedding
   window on this bridge with `frame.scene.nack` (`invalid`, `too_large` or
   `version_unsupported`) when it names a revision, and drops anything else. An engine whose
   handle has no `scene` gets `version_unsupported`. The engine posts its answers through the
   `onSceneMessage` mount option.
2. Keep `revision` and an id → object map. Apply snapshots after their last part and diffs only on
   their base. Ack with `frame.scene.ack`.
3. Resolve `characterRef` through the engine's character catalog. Use the explicit default character
   when `fallback` is true, or when the reference is missing, incompatible, quarantined or not loaded.
   Never block the scene on an asset.
4. Animate from `animation`. Honour `prefers-reduced-motion`.
5. Dispose everything an entity holds on remove, on a snapshot that leaves it out, and on
   `host.dispose`.
6. Report `frame.scene.perf` as above. Use `busy` with `retryAfterMs` instead of queuing work.

## Pinned by

- `packages/spatial/test/sim-scene.test.ts`: a fake engine on the real validators. It covers:
  - snapshot then diffs converge; a 451-entity snapshot is split within budget;
  - coalescing while in flight; stale acks are ignored;
  - a revision gap, a timeout and `busy` each recover; `version_unsupported` stops the feed;
  - perf reports are delivered; dispose cancels;
  - both-way validation, and the origin refusal.
- `packages/workspace-ui/tests/unit/hosted-agent-sim-controller.test.ts`: scene messages reach the
  feed only from a running frame of the current attempt and never move the launch state.
- `packages/workspace-ui/tests/unit/virtual-scene-wire.test.ts`: the map's graph and layout map to
  wire entities that pass the engine-side validator, with lead routes and character references.
