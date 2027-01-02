# Scene manifest data

Tracked placement manifests for the HQ home/work scenes. These files mirror
`agent-sim`'s `scenes/sim/assets/{home,work}/`. The engine is the source of
truth: when it changes a file there, copy the change here.

`scripts/build/assets/sync-assets.ts` stages these into `apps/web/public/assets/worlds/`
so the shell resolves same-origin manifest URLs from the
protocol's `hqHomeManifest` / `hqWorkManifest`. Runtime models, textures, and
audio are never staged here; the Sim host mounts the engine through
`window.__adeaAgentSim.mount`, registered by the engine entry listed in the
export's `engine.json` (`apps/web/src/lib/sim-host-entry.ts`).
