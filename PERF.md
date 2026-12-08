# Performance ledger

Measurements before optimization work, and the disposition of every attempt
(kept and reverted alike). Baselines recorded 2026-09-13 on the reference
macOS ARM64 machine unless noted. Re-measure the same way before claiming a
regression or a win.

## Baselines (2026-09-13)

| Surface                                                  | Metric                                | Baseline                                                         | Budget / target            |
| -------------------------------------------------------- | ------------------------------------- | ---------------------------------------------------------------- | -------------------------- |
| Desktop warm boot (launcher → loopback server answering) | wall clock                            | 1.1s (3-run median)                                              | < 5s                       |
| Desktop static serving (loopback)                        | GET `/`                               | 0.86ms, 3.9KB                                                    | -                          |
| Client bundle (desktop SPA)                              | total JS+CSS                          | 1.1MB, largest chunk 321KB, entry 77KB gzipped, CSS 22KB gzipped | < 200KB gzipped initial JS |
| Web lane TTFB (adea.dev, Cloudflare)                     | `time_starttransfer`                  | 140–170ms                                                        | < 200ms p95                |
| Same-origin API proxy overhead                           | OPTIONS preflight via shell vs direct | none measurable (122ms vs 135ms, network-dominated)              | -                          |
| Hashed static asset caching                              | headers                               | (not taken, see ledger)                                          | immutable                  |
| **Update download**                                      | bytes per release                     | **117MB** → **705KB** slim, verified live                        | minimized                  |
| **Post-update expansion**                                | launcher reinstall                    | **2–4 min** → **~10s relaunch**, verified live                   | eliminated                 |

## Ledger

| Idea                                                      | Baseline → Result                                                                                                                                                                                    | Verdict                                                              | Why                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chat transcript projection (M13)                          | **measured 2026-09-26**, 1000-event window, 40 runs: **~62ms → ~19ms** per full projection (3×). `ChatTranscript` also projected the same window twice per evaluation; memoizing halves that again   | **kept** (M13 audit)                                                 | The projector ran `redact()` twice per event, and each call materialized the whole 16 KiB bounded window via `Array.from().filter().slice().join()` only to keep 160 or 4096 code points. It now stops walking at the limit, `stateFor` is read once, and the per-stream `eventIdentity` is hoisted out of a 1000-element `.some()`. Guarded by `chat-surface.test.ts` (control-character stripping, code-point-safe truncation at the bound).                                                       |
| Slim update archives (app layer only, runtime-hash gated) | **verified live 2026-09-14 (v0.25.3 → v0.25.4)**: 122.8MB → **705KB** download (174×), 2–4min expansion → **~10s relaunch**, CEF framework untouched                                                 | **kept** (#407; refined by #411 runtime hash; #412 dual hash fields) | The only measured red. First slim attempt was 26MB with `Contents/MacOS` included; excluding it (runtime hash over CEF + bun + launcher) got the archive to ~705KB. Any runtime bump falls back to the full archive.                                                                                                                                                                                                                                                                                 |
| Boot bind-retry (30 × 1s) in the shell                    | fixed a real post-update relaunch death (EADDRINUSE-style uncaught throw)                                                                                                                            | **kept** (#401)                                                      | Correctness gate for the update path; not a micro-optimization.                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Cache headers on loopback static assets                   | not taken                                                                                                                                                                                            | skipped                                                              | Serving is already <1ms on loopback; CEF's cache behavior is unmeasurable behind that. No measurable win to keep.                                                                                                                                                                                                                                                                                                                                                                                    |
| `injectBridge` result caching per mtime                   | not taken                                                                                                                                                                                            | skipped                                                              | HTML is 3.9KB and served in <1ms; below noise by construction.                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Streaming static files instead of `arrayBuffer()`         | not taken                                                                                                                                                                                            | skipped                                                              | Largest non-update file is <500KB on loopback (<1ms); no user-visible delta possible.                                                                                                                                                                                                                                                                                                                                                                                                                |
| Delta/patched updates (binary diff vs full CEF)           | not taken                                                                                                                                                                                            | deferred                                                             | Slim archives already cut ~99% of transfer; diff tooling adds infra for marginal additional gain. Revisit only if CEF starts changing per release.                                                                                                                                                                                                                                                                                                                                                   |
| Conversation day dividers                                 | `Intl.DateTimeFormat.format` called **2n times** per memo run to test n-1 adjacency conditions → **n+1**                                                                                             | **kept** (M12 audit)                                                 | Each message's day is formatted once and compared against its neighbour's cached string. The formatter itself was already hoisted; the call count was not.                                                                                                                                                                                                                                                                                                                                           |
| Chat conversation derivations + projection                | full window sort to read element 0 (title) / element -1 (status) → **linear min/max**; conversation list re-filtered inside the project map (O(projects x conversations)) → **single-pass bucket**   | **kept** (M12 audit)                                                 | Both derivations answered an O(n) question with an O(n log n) sort. Both were exported and had NO direct test, so this is also new coverage: the cases a naive rewrite gets wrong (an earlier event carrying no prompt text must not shadow the first prompt that does; status reads the current generation only; out-of-order windows order by sequence, not position). The tests were verified to fail against the naive rewrite.                                                                  |
| `mergeSessionEvents` per streamed frame                   | 200 events + 1 appended **0.053ms → 0.038ms**; 1000 + 25 **1.656ms → 1.040ms** (same output verified identical for 0/1/50/999/1000/1500 events)                                                      | **kept** (M12 audit)                                                 | Two fixes: the incoming identity is hoisted out of the dedupe scan (it was rebuilt for every retained event on every frame), and an already-ordered window within the retention limit skips the sort. A Set of identities was tried for batch appends and **measured worse** in the dominant single-append shape (0.237ms vs 0.160ms at 1000) because rebuilding it costs more than the scan it replaces, so it was dropped rather than shipped.                                                     |
| Pending-dispatch index predicate (db)                     | `EXPLAIN (ANALYZE, BUFFERS)` on a workspace with 722 dispatches (716 notified, 6 pending): **26 buffers and `Rows Removed by Filter: 716`** → **3 buffers, 0 rows removed**                          | **kept** (M12 audit)                                                 | The index existed only to serve `notified_at IS NULL`, but as a full index it could not: the scan is ordered by `workspace_sequence` and pending rows are the NEWEST, so Postgres walked the workspace's whole dispatch history and heap-checked each row. A partial index holds only the pending rows, so the plan is O(pending) instead of O(total retained). Migration `0027_fast_storm.sql`.                                                                                                     |
| `listRuntimeNodesForUser` round trips (db)                | **2N+1 → 2 queries for the whole list**                                                                                                                                                              | **kept** (#619)                                                      | It selected only ids and then re-read each node and its keys through `readRuntimeNode`, reassembling a list the caller already had every row for. The view builder is now a pure function over a node row plus its keys, so one read and one list share it. Node counts are small, so this is hygiene rather than a measured win.                                                                                                                                                                    |
| `listMessagesForUser` round trips (db)                    | 2 queries per message: 20 msgs 53 rt/74.5ms, 40 msgs 93 rt/130.6ms → **7 round-trips flat**: 20 msgs 7 rt/34.2ms, 40 msgs 7 rt/32.5ms                                                                | **kept** (#619)                                                      | The page is capped at 100, so a full page cost ~204 sequential round trips. Mentions and artifact references are now fetched for the whole page in two queries and grouped in memory. At the 100-message cap that is 204 → 7. `messageSummary` stays as a single-row wrapper so every other call site is unchanged.                                                                                                                                                                                  |
| `listTasksForUser` round trips (db)                       | **measured 2026-09-26**, 2 queries per task and NO limit: 10 tasks 31 rt/65.6ms, 30 tasks 71 rt/96.7ms, 60 tasks 131 rt/138.0ms → **5 round-trips flat**: 10 tasks 5 rt/32.8ms, 60 tasks 5 rt/41.8ms | **kept** (M12 audit)                                                 | Reachable from the workspace bootstrap endpoint, so the cost scaled with a workspace's task count: a 500-task workspace was ~1000 round trips for one GET. Now two batched reads (dependencies + execution attempts) for the whole page, and a 200-row cap matching `search` and `listMessagesForUser`. At 60 tasks that is 26x fewer round trips and 3.3x faster, and growth is flat instead of linear, roughly 3.3s to 0.13s against a remote database at 25ms a round trip.                       |
| Terminal input drain poll                                 | flat 100Hz while any input was queued (~50 wake-ups per keystroke burst against a full window, doing nothing) → **backoff to 10Hz when stalled, immediate on the credit frame**                      | **kept** (M12 audit)                                                 | The one wake signal no inbound frame reports is the LOCAL socket buffer draining, so a fallback poll still has to exist. A `data` frame does report credit, so the common case now wakes on that frame instead of the next tick. The fallback only backs off when a tick makes no progress, and resets on any drain or reconnect. Worst case adds 90ms of latency in a fully-stalled queue; the common path is unchanged. Guarded by a test that stalls the window, then frees it with a data frame. |
| Chat transcript re-render (M13)                           | `ChatView` re-read its own accumulator on a 100ms interval for as long as the surface was mounted; a timer that ran while nothing streamed, and still rendered a tick stale                          | **kept** (M13 audit)                                                 | The stream already delivers every accepted frame through `onFrame`. `openTranscript` now returns `subscribe(listener)` and the view renders from that, so there is no timer at all when idle. Guarded by `chat-conversation-model.test.ts` (per-frame delivery, unsubscribe, release on close).                                                                                                                                                                                                      |

## Plugins › Skills chunk (2026-11-21, #278)

Measured on the cloud Linux runner (Bun 1.4.4, Vite 8.3.8, Solid 2) from the desktop client build
(`bun run --cwd apps/desktop shell:client:build`), with the sizes Vite reports for
`apps/web/dist-desktop/client/assets`. The pane loads through the Plugins dialog's lazy
`import('./skills-pane')` and the client through `import('@adea-ai/dev-view/skills-client')`, so
neither is in the entry chunk or in the Plugins dialog chunk; nothing in the entry or the Plugins
dialog chunk carries the Skills copy.

| Chunk                                                | Raw          | Gzip         |
| ---------------------------------------------------- | ------------ | ------------ |
| `skills-pane` (pane, Browse, Installed, plan dialog) | 27.99 kB     | 8.49 kB      |
| `skills-client`                                      | 1.80 kB      | 0.82 kB      |
| `radio-group`, `radio` (not loaded before Skills)    | 12.92 kB     | 4.95 kB      |
| `input`, `input-control`, `field-context`            | 3.23 kB      | 1.61 kB      |
| **Loaded when Skills first opens**                   | **45.94 kB** | **15.87 kB** |

"Loaded when Skills first opens" is every chunk the two lazy imports reach that the desktop entry,
the workspace navigation and the Plugins dialog do not already load. The Dev Runtime chunks the
client imports are already loaded by the desktop entry, so they are not counted.

## Virtual view scene budget (2026-10-31, #27)

Measured on the cloud Linux runner (Bun 1.4.4), not the reference Mac. The workload is a large
workspace: 60 agents, 200 conversations, 6 recent turns each and 3 child jobs per live turn
(2,061 scene entities). `packages/app-core/test/scene-performance.test.ts` enforces the budgets;
they sit roughly 10x above these measurements so they catch a complexity regression, not noise.

| Path                                                                    | Measured                                    | Budget            |
| ----------------------------------------------------------------------- | ------------------------------------------- | ----------------- |
| Clean load: snapshot → graph → layout                                   | 7.4–22ms (5 runs)                           | < 250ms           |
| First registry apply (2,061 handles, no renderer)                       | 10ms                                        | -                 |
| One status change: rebuild, diff, layout, apply                         | 17ms, ≤ 4 updates                           | < 120ms, 0 create |
| Live handles after 10 workspace switches, then clear                    | equal to graph, 0                           | bounded, 0        |
| Virtual route JS (`check-client.mjs`; map, Message Octy, scene channel) | 41,249 → 100,393 raw / 15,420 → 36,850 gzip | 118,784 / 39,900  |

The map draws at most 6 turn markers per conversation and counts the rest, so a busy conversation
never grows the DOM. Frame time, memory and asset load time of the hosted Agent Sim engine are not
measured here: that engine is private and is measured with its own pack.

### Cross-view consistency and lifecycle qualification (2026-11-07, #27)

`packages/workspace-ui/tests/unit/spatial-list-consistency.test.tsx` mounts Virtual view's list
(`VirtualRoomControls`) and map (`VirtualSceneMap`) on one query cache against a fake durable
store, replays the realtime path through `queryKeysForEvent` / `workspaceScopeKeys`, and compares
the two surfaces and a fresh load. The event re-read and timer teardown checks were each
shown to fail with their code reverted (negative controls).

| Guarantee                                                                                        | Result (fixture)          |
| ------------------------------------------------------------------------------------------------ | ------------------------- |
| Same conversations, same names in list and map (default 1:1 lane reads as its Agent; #1937)      | pass                      |
| One selection: choosing in either surface marks it in the other                                  | pass                      |
| Rename, archive, create, then a lead turn, each reach both surfaces through their event          | pass; turn needed the fix |
| Dropped events, then resync: list and map equal a fresh load on a new cache                      | pass                      |
| No message body or `message:` entity in scene state, wire payload or map DOM (canary)            | pass                      |
| 12 remounts with workspace switches: 0 intervals, 0 window listeners, 0 query observers, 0 nodes | pass                      |
| Scene size per round equals the workspace on screen (bounded, no growth)                         | pass                      |

Fixed while qualifying: the map only re-read lead turns on its 15 s timer, so a turn started from
Agent view or recovered by a resync lagged. The map now re-reads whenever the conversation list
refetches (every message and channel event, and every resync) and every 5 s while a focused turn
is live, as Threads does. Naming and order were aligned separately in #1937.

Not covered by fixtures, so still owed to integrated qualification: frame time, GPU memory and
asset load on the reference Mac and a lower-end target; the hosted Agent Sim engine's own
resource disposal; real relay replay and cursor resync against a server; message ordering, edits,
deletions and replies inside a transcript (Virtual view has no transcript of its own: it opens the
conversation in Agent view, so there is one Message timeline by construction).

### Integrated scene measurements (2026-11-10, #27)

The real HQ engine (Agent Sim engine pack 0.16.0, agent-sim `f577b566`) driven by
`agent-sim/scripts/workspace-scene-bench.ts`: 200 conversations / 60 agents (731 scene entities),
20 one-entity diffs, then 10 workspace switches. Headless Chromium 153, 1440x900, on the reference
Mac (Mac14,5, Apple M2 Max, 30-core GPU through ANGLE Metal, 64 GB, macOS 27.2, 60 Hz display).
Three runs per row; the "settled" rows are fresh windows taken 6 s and 12 s after the last switch.

| Measure (budget from `docs/specs/sim-bridge-scene.md`)   | Reference Mac (Metal)              | Lower-end proxy: same GPU, CPU 4x slower   |
| -------------------------------------------------------- | ---------------------------------- | ------------------------------------------ |
| `loadMs`, first snapshot (≤ 2 s reference)               | 79–100 ms                          | 361–440 ms                                 |
| `loadMs`, after a workspace switch                       | 309–321 ms                         | 1.15–1.35 s                                |
| `applyMs`, one-entity diff (≤ 4 ms)                      | 0.2–0.3 ms                         | 0.6–1.0 ms                                 |
| Frame p50 / p95 after diffs (p95 ≤ 16.7 / ≤ 33 ms)       | 16.7–17.0 / 18.1–19.5 ms, 0 long   | 79–85 / 84–129 ms, nearly every frame long |
| Frame p50 / p95, settled after switches                  | 16.6–16.8 / 17.9–19.1 ms, 0–1 long | 71–82 / 77–102 ms, every frame long        |
| Window spanning the switch burst                         | 10 frames, p50 ≈ 553 ms            | 0 frames for 13–15 s                       |
| GPU estimate (`gpuBytes`) after load / after 10 switches | 40.8 MB / 40.8 MB (no growth)      | 40.8 MB / 40.8 MB                          |
| JS heap after 10 switches (CDP `JSHeapUsedSize`)         | 41–43 MB                           | 41–42 MB                                   |
| Refused revisions                                        | 0                                  | 0                                          |

Reading the numbers:

- On the reference Mac the scene holds vsync (p50 16.7 ms, no long frames once settled). The p95
  budget of 16.7 ms is measured as the interval between drawn frames, so vsync jitter alone puts it
  at 18–19 ms; treat "p50 at the refresh interval with no long frames" as the pass condition until
  the budget is restated.
- A workspace switch is a full re-snapshot: about 300 ms with no frames on the reference Mac.
- Resources stay flat: GPU estimate and heap after 10 switches equal the first scene's.
- With the CPU slowed 4x the 731-entity scene drew at about 12 fps and a switch took 1.2–1.35 s:
  it was CPU-bound, not GPU-bound. Fixed in agent-sim !17 (#5), see below.

After agent-sim !17 (characters baked once into static models and cloned per agent; static scene
objects keep their matrices), same bench, three Metal runs and two 4x-CPU runs:

- Reference Mac: first load 24–27 ms, a workspace switch 5.7–6.8 ms (was about 310 ms, and frames
  keep drawing through the switch burst), settled p50 / p95 16.7 / 18.3 ms, JS heap about 21 MB.
- Lower-end proxy (CPU 4x): first load 101–114 ms, a switch 22–31 ms, after diffs 17.6–18.9 /
  20.6–22.2 ms, settled 17.1–17.7 / 19.7–20.2 ms. The lower-end budget (p95 ≤ 33 ms) is **met**.
- About 20 agents using the default character were not drawn before !17; they now render.
- Software rendering (SwiftShader, no GPU) drew 0–3 frames per 5 s window and is not a usable
  target; Virtual view needs a hardware GPU.
- A real lower-end device has not been measured; the 4x CPU throttle is the stand-in.

### Diagnostics

`createSceneProfiler` (`@adea-ai/app-core/scene-graph`) ranks hot spots by phase across four
areas: `update` (build, layout, diff, apply, place, and the renderer binding per entity kind),
`conversation_list`, `asset` and `animation`. Adea times `update` and `conversation_list`; the
Agent Sim engine's `ScenePerformanceReport.milestones.phasesMs` entries go in with `record`. To
profile the map in a browser, set `localStorage['adea:scene-profile'] = '1'`, reload, open
Virtual view, then run `adeaSceneProfile.hotSpots()` in the console. Off by default; it holds
phase names and durations only.

## Renderer change (2026-11-25)

macOS now draws the window with the system webview; Windows and Linux bundle
CEF ([ADR 0006](https://adea.dev/docs/decisions/adea/adr-038-browser-lanes-and-desktop-shell/),
"Renderer change (2026-11-25)"). The baselines above were measured on the CEF
build, so re-measure warm boot, RSS and the scene budgets on WKWebView before
comparing against them.

- Size (Adea 0.143.0 arm64): the app drops by about 280 MB, the Chromium
  Embedded Framework and its five helper apps, from 439 MB to about 155 MB. The
  DMG should drop from 174 MB to about 65-80 MB (estimate, not measured).
- Updates: the slim-archive rows above are history. Neither this repo nor the
  app framework still has the runtime-hash gate, and releases ship the full
  archive, so the smaller app is also the smaller update.
- CDP-based measurements (`JSHeapUsedSize` above) do not exist on macOS any
  more. Use the Web Inspector's Timelines tab (Inspect Element in Adea (Dev)), or
  measure on Linux.

## Rules

- New perf claims need a same-method before/after measurement (this skill's
  workflow: measure → identify → fix → verify → guard).
- `Neutral is a revert`: if a change doesn't beat the baseline beyond noise,
  it does not land.
- The update pipeline's budget: an incremental release should download the
  app layer only (single-digit MB) and apply without a launcher reinstall.
