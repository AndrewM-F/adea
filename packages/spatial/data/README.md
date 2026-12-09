# Scene manifest data

Tracked placement manifests for the HQ home/work scenes. These files mirror
`agent-sim`'s `scenes/sim/assets/{home,work}/`; the engine is the source of
truth; changes land here via the cutover sync and must be re-mirrored when
the engine edits them.

`scripts/build/assets/sync-assets.mjs` stages these into `apps/web/public/assets/worlds/`
so the shell (and the entitlement-gated engine remote it mounts on official
domains and packed builds) resolves same-origin manifest URLs from the
protocol's `hqHomeManifest` / `hqWorkManifest`. Runtime models, textures, and
audio are never staged here; the Sim host mounts the engine through
`window.__adeaAgentSim.mount`, registered by the engine entry listed in the
export's `engine.json` (`apps/web/src/lib/sim-host-entry.ts`).
