// The bridge's channel name, version and message-event shape. Both the frame messages
// (messages.ts) and the scene feed (scene.ts) stamp and check these, so they live apart from
// either: messages.ts imports scene.ts, and scene.ts importing messages.ts back made a cycle.

export const SIM_BRIDGE_CHANNEL = 'adea.agent-sim.bridge'
export const SIM_BRIDGE_VERSION = 1

/** The parts of a `MessageEvent` the bridge reads. */
export type SimMessageEventLike = Readonly<{ origin: unknown; source: unknown; data: unknown }>
