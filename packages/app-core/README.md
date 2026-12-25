# App core

Small application-level contracts shared by the web shell, including workspace
scene identifiers and URL-to-scene parsing.

## Scene graph (`@adea-ai/app-core/scene-graph`)

The UI-free data layer for Virtual view (M26). Virtual view is an abstraction of
Agent view, so it maps the read models Agent view already holds into a
scene-entity graph and never owns product state:

- `buildSceneGraph` turns one workspace snapshot (durable agents, with the
  workspace lead as the Pi durable assistant; 1:1, group and project
  conversations; per-session threads; lead turns; delegated child jobs; tasks;
  the local runtime's availability) into entities keyed by stable backend ids
  (`agent:<id>`, `child_job:<delegationId>`, ...). The result does not depend
  on input order, so replay and a clean load produce the same graph. Missing
  parents, duplicate ids and rows from another workspace are reported as
  diagnostics.
- `scenePresentation` and the `*Status` mappers give a versioned status to
  presentation mapping (animation, indicator, tone) that keeps animation apart
  from lead-turn, child-job and task states. An offline runtime shows live work
  as `offline`, never as failed. `coalescePresentation` holds back flapping
  progress.
- `diffSceneGraph` and `createSceneEntityRegistry` turn successive graphs into
  create, update, replace and remove calls on a renderer-supplied binding, and
  dispose everything on a workspace switch or `clear`.
- `layout.ts` places each entity on the workspace map as a pure function of the graph and
  the conversation order, and `profile.ts` records where a frame's time goes.

There is no Three.js code here; rendering binds to the registry.
