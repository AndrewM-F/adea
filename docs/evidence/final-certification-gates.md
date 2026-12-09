# Final certification gates (adea)

This is the evidence map for adea's final gates: #42 (M22.03), #130 (M22.04),
#536 (M22.02) and #475 (M23.01). The Control Plane gates (control-plane#74,
#197, #188, #190) have their own map in that repository
(`docs/evidence/final-certification-gates.md`). This is a work map, not a
certification report. A gate passes only when every row has evidence from the
exact candidate, and the live rows have none until the live run happens.

- Machine map: [`final-certification-gates.v1.json`](final-certification-gates.v1.json)
- Runner: [`scripts/evidence/final-certification-gates.mjs`](../../scripts/evidence/final-certification-gates.mjs)
- Runner tests: [`scripts/evidence/final-certification-gates.test.ts`](../../scripts/evidence/final-certification-gates.test.ts)
- #536 work map: [`docs/guides/chat-certification-evidence-map.md`](../guides/chat-certification-evidence-map.md)

```sh
bun install --frozen-lockfile
bun scripts/evidence/final-certification-gates.mjs check
CONTROL_PLANE_DIR=../control-plane bun scripts/evidence/final-certification-gates.mjs run --out final-certification-receipt.json --logs final-certification-logs
bun scripts/evidence/final-certification-gates.mjs live             # the live-only steps, with commands
bun scripts/evidence/final-certification-gates.mjs run --gate 475   # one gate
```

`run` executes each offline row once, in its package directory, and records
the exit code, duration and log. It lists the live rows as `live-only`. A row
whose prerequisite is missing (`CONTROL_PLANE_DIR` for the cross-repository
rows) is `unavailable`, never passed. Row `A42-01` builds the workspace; the
other rows import the built packages.

## Current scope

Read each gate's original text through this table. The acceptance intent is
kept: exact versions, no silent failover, E2E privacy, restart and recovery,
evidence on packaged builds. The retired components are not certified because
they are gone.

| Original text                                                       | What it means now                                                                                                                                               |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent HQ                                                            | Adea: the desktop app, web, mobile and the `adea` CLI. Octy is the built-in lead.                                                                               |
| Self-hosted Control Plane reference deployment, `remote_host`       | A VPS running the Local composition with `adea serve` ([VPS guide](https://adea.dev/docs/cookbook/run-adea-on-a-vps/)), enrolled as one of the user's machines. |
| Remote Runtime Gateway, RuntimeConnection through the Control Plane | Removed. The E2E relay (Worker and Durable Object) carries sealed commands to the chosen machine.                                                               |
| Single-node Restate                                                 | Removed. The device Pi host uses embedded SQLite.                                                                                                               |
| RemoteContentEnvelope, HPKE (#189)                                  | Relay envelopes sealed to the device and the workspace content key, under a signed keyring.                                                                     |
| Agent HQ Cloud relay                                                | The adea Worker and relay Durable Object, which hold routing metadata and ciphertext only.                                                                      |
| Live Cortana or context-provider certification                      | A post-MVP add-on (#478). The MVP gate is the no-provider baseline and conforming fakes.                                                                        |

Each machine runs its own durable Pi agent with its own keys, vault and
provider keys. The hosted side holds accounts, configuration and relay
brokering, and never runs a turn.

## adea#42 (M22.03): certify Adea + Control Plane Local execution on a desktop and on a VPS

| Row    | Requirement                                                                      | Lane                                | Command                                                                                                                                                                                                                                                                                                                                          |
| ------ | -------------------------------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A42-01 | Build the workspace                                                              | offline                             | `bun run build`                                                                                                                                                                                                                                                                                                                                  |
| A42-02 | Relay routes sealed commands; lead turns over the relay; primary approves        | offline                             | `apps/web`: `test/pi-device-relay*.test.ts test/lead-turn-relay.test.ts`                                                                                                                                                                                                                                                                         |
| A42-03 | Desktop Pi device: keyring, content keys, approvals, local credentials           | offline                             | `apps/desktop`: `tests/pi-device*.test.ts`                                                                                                                                                                                                                                                                                                       |
| A42-04 | Headless CLI: enrollment sends no secret, signed updates                         | offline                             | `apps/desktop`: `tests/cli*.test.ts`                                                                                                                                                                                                                                                                                                             |
| A42-05 | Web and mobile relay clients                                                     | offline                             | `packages/api-client`: `tests/unit/relay-*.test.ts tests/unit/machine-*.test.ts`                                                                                                                                                                                                                                                                 |
| A42-06 | Chosen machine kept, no silent failover                                          | offline                             | `packages/types`: `tests/execution-location.test.ts`                                                                                                                                                                                                                                                                                             |
| A42-07 | Private content stays sealed                                                     | offline                             | `apps/web`: `test/desktop-private-content.test.ts` and content tests                                                                                                                                                                                                                                                                             |
| A42-08 | Decision-layer client decodes control-plane#558                                  | offline                             | `packages/dev-view`: `tests/control-plane-contract-conformance.test.ts`                                                                                                                                                                                                                                                                          |
| A42-09 | Control Plane side of the journey                                                | offline (needs `CONTROL_PLANE_DIR`) | `bun scripts/final-certification-gates.ts run --gate 74` in the CP checkout                                                                                                                                                                                                                                                                      |
| A42-10 | Execution location copy and machine connect                                      | offline                             | `packages/workspace-ui`: `tests/unit/execution-location-copy.test.ts tests/unit/machine-connect.test.ts`                                                                                                                                                                                                                                         |
| A42-L1 | Desktop journey on the packaged build                                            | **live**                            | Live-run runbook steps 1-11                                                                                                                                                                                                                                                                                                                      |
| A42-L2 | Octy on a VPS while the desktop is offline                                       | **live**                            | `curl -fsSL https://adea.dev/install.sh \| ADEA_INSTALL=cli sh && adea status --secret-store file && adea login && adea workspace use <id> && adea service install --name cert-vps`                                                                                                                                                              |
| A42-L3 | Web and mobile drive each machine                                                | **live**                            | Runbook step 9; `adea sessions approve <code>` on the VPS                                                                                                                                                                                                                                                                                        |
| A42-L4 | Exact versions                                                                   | **live**                            | `adea --version && adea status`; About panel; `bunx wrangler deployments list`                                                                                                                                                                                                                                                                   |
| A42-L5 | Workspace scene benchmark (adea#27) on the reference Mac and a lower-end machine | **live**                            | In agent-sim: `bun run engine:export && bun scripts/workspace-scene-bench.ts`, open 127.0.0.1:4317, record loadMs, applyMs, frame p50/p95 and memory over 10 workspace switches against the budgets in `docs/specs/sim-bridge-scene.md` (headless SwiftShader floor: load 62-73 ms, apply 0.5-0.7 ms, frame p50 about 340 ms with 60 characters) |

## adea#130 (M22.04): Local machines with the no-provider baseline

| Row     | Requirement                                           | Lane                                | Command                                                                                    |
| ------- | ----------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------ |
| A130-01 | Control Plane client stays inside the public contract | offline                             | `apps/web`: `test/control-plane-*.test.ts`                                                 |
| A130-02 | Built-in Octy profile pin; unknown pin refused        | offline                             | `apps/web`: `test/agent-profile-pin.test.ts test/agent-profile-availability.test.ts`       |
| A130-03 | No provider, disabled provider, fake provider         | offline (needs `CONTROL_PLANE_DIR`) | `bun run --filter @control-plane/context test && … cortana-context-adapter test`           |
| A130-04 | Remote commands and results stay E2E encrypted        | offline                             | `apps/web`: `test/pi-device-relay.test.ts test/lead-turn-relay.test.ts`                    |
| A130-L1 | No-provider turns complete on both machines           | **live**                            | During A42-L1 and A42-L2                                                                   |
| A130-L2 | Compatibility window and upgrade/rollback boundary    | **live**                            | `adea update --check && adea update && adea service install --name cert-vps`, rerun a turn |

## adea#536 (M22.02): Chat readiness

| Row     | Requirement                                                           | Lane     | Command                                                                                                                                                                                                           |
| ------- | --------------------------------------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A536-01 | Chat behavior in source                                               | offline  | `packages/dev-view`: `bun test … tests`                                                                                                                                                                           |
| A536-02 | Desktop Chat host, presentation, first run                            | offline  | `apps/web`: `test/desktop-chat-*.test.ts test/desktop-first-run-chat.test.ts`                                                                                                                                     |
| A536-03 | Installed-artifact harness keeps missing native evidence pending      | offline  | `bun test scripts/installed-app/installed-app-acceptance*.test.ts scripts/installed-app/installed-app-ui-rows.test.ts scripts/e2e/visual-lane-evidence.test.ts`                                                   |
| A536-04 | Desktop auth, IPC and origin boundaries                               | offline  | `bun run test:security`                                                                                                                                                                                           |
| A536-05 | Audit, budget, soak and optional-view verdicts; event log bound       | offline  | `bun test scripts/e2e/agent-view-a11y-assessment.test.ts scripts/chat-*-verdict.test.ts scripts/installed-app/installed-app-optional-view-verdicts.test.ts apps/desktop/tests/dev-runtime-harness-events.test.ts` |
| A536-L1 | Owner journey and Dev/Chat switching on the installed stable artifact | **live** | `bun run test:packaged:owner-journey`, then the admitted native run                                                                                                                                               |
| A536-L2 | First-install defaults, opt-in views, no Agent Sim before opt-in      | **live** | The A536-L1 installed run, with its UI rows and the 12 optional-view rows (`scripts/installed-app/installed-app-optional-view-rows.ts`)                                                                           |
| A536-L3 | WCAG 2.2 AA of Chat                                                   | **live** | `bun run test:a11y:agent-view`, `node scripts/e2e/audit-a11y-dev-view.mjs` and the manual keyboard and VoiceOver pass                                                                                             |
| A536-L4 | Performance budgets and 24-hour soak                                  | **live** | `bun run test:performance:dev-runtime && bun run test:performance:agent-view`, then the soak lane with `ADEA_DEV_RUNTIME_SOAK_DURATION_MS` and `ADEA_CHAT_SOAK_DURATION_MS` at `86400000`                         |
| A536-L5 | Packaged and visual lanes                                             | **live** | `bun run test:packaged && bun run test:e2e:visual:chat`                                                                                                                                                           |

## adea#475 (M23.01): web and mobile remote control on a desktop and a VPS

| Row     | Requirement                                                        | Lane     | Command                                                                                                     |
| ------- | ------------------------------------------------------------------ | -------- | ----------------------------------------------------------------------------------------------------------- |
| A475-01 | Relay sessions: approval, revocation, replay, wrong target, expiry | offline  | `packages/api-client`: `tests/unit/relay-session*.test.ts tests/unit/relay-machines.test.ts`                |
| A475-02 | Server-added keyring entry refused; keys rotate on revocation      | offline  | `apps/desktop`: `tests/pi-device-relay-keyring.test.ts tests/pi-device-relay-content-keys.test.ts`          |
| A475-03 | Several machines per workspace; the chosen machine only            | offline  | `apps/web`: `test/pi-device-relay.test.ts test/pi-device-relay-primary.test.ts`                             |
| A475-04 | Relay approvals UI and machine connect                             | offline  | `packages/workspace-ui`: `tests/unit/relay-approvals.test.ts tests/unit/machine-connect.test.ts`            |
| A475-L1 | The journey on both machines from web and mobile                   | **live** | Runbook steps 5-9; `adea sessions approve <code>`                                                           |
| A475-L2 | Offline, reconnect and revoke matrix; no move to another machine   | **live** | `adea service uninstall`/`install`, `adea update` mid-turn, `adea sessions revoke <code>`, desktop relaunch |
| A475-L3 | Canary absent from Worker, Durable Object and PostgreSQL           | **live** | `bunx wrangler tail --format json`, `pg_dump --data-only … \| grep -c CANARY-` = 0                          |
| A475-L4 | Relay latency and 24-hour soak                                     | **live** | `bun run test:soak:dev-runtime`; runbook PERF-06                                                            |

## Recorded offline run (2026-10-31)

Run with `CONTROL_PLANE_DIR=<control-plane checkout> bun scripts/evidence/final-certification-gates.mjs run`
at `f110db5f` (base `2a97fafd`) in a Linux x64 container, Bun 1.4.4. It is a
pre-candidate rehearsal, not exact-candidate evidence. All 22 offline rows
passed (A42-09 ran the Control Plane's CP74 rows at control-plane `ad05fdba`).
The 15 live-only rows have no evidence yet; they need the packaged desktop
build, a VPS, a phone and a browser, and production read access.
