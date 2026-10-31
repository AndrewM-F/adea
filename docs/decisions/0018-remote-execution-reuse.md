# ADR 0018: Remote execution reuse (Cua, Pi Env) under local-first Pi

- Status: Accepted (recommendation; adopts no new dependency)
- Date: 2026-10-31
- Scope: Whether Adea reuses the Cua SDK, `@earendil-works/pi-env` or another
  open-source remote-agent stack to run Pi Durable on a user's machines, and
  what the smallest Pi Durable integration is. Resolves #1568. It does not
  change the device relay, the device Pi host or any implementation owner.

## Context

The architecture decided on 2026-10-30 is local first:

- Each machine (the user's PC or the user's own VPS) runs its own
  self-contained durable Pi agent, Octy, with its own provider keys, vault,
  plans, ledger and profiles. Nothing is pooled across machines.
- One primary device per user holds the extra configuration and signs the
  sender keyring.
- Hosted Adea (Cloudflare Worker, Railway control-api, Postgres) holds only
  accounts, configuration and relay brokering. It never holds provider keys or
  agent state.
- Web and mobile are thin remote controls over an end-to-end encrypted relay
  (one Durable Object per device). An offline machine is reported, and commands
  are queued for a bounded time; nothing fails over silently.

#1568 asked, before that decision, whether Cua or another stack should supply
the remote-agent layer, and what the minimal Pi Durable worker integration is.
The research comment on #1568 (2026-10-21) inventoried the candidates. This
record rechecks the versions and applies the result to the local-first shape.

## Candidates (checked 2026-10-31)

| Candidate                                                   | Version / license                                                                                                                                                                                                                  | What it is                                                                                                                                                                             |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cua SDK `@trycua/cua`                                       | npm `0.9.0` (2026-10-24), MIT                                                                                                                                                                                                      | Sandbox/VM lifecycle and computer-use SDK; `cua daemon`, Cua Driver and Lume are MIT.                                                                                                  |
| Cua Spaces (`cua-spacesd`, `cua-relay`, streaming, viewers) | FSL-1.1-MIT per [`legal/LICENSING.md`](https://github.com/trycua/cua/blob/0aebcf2b4a0a94fbb6f87a99fb4844c63e5c9cdc/legal/LICENSING.md) at `0aebcf2b`                                                                               | Remote computer server, relay, persistent agents, Keyvault, media streaming. FSL forbids use in a competing commercial product or service; hosted offering needs a commercial license. |
| Cua Driver perception models                                | Bundles third-party model licences including AGPL-3.0-only (same licensing map)                                                                                                                                                    | Computer-use perception for the MIT driver.                                                                                                                                            |
| `@earendil-works/pi-env`                                    | npm `1.4.0` (2026-10-21), MIT; depends on `@earendil-works/pi-durable` and `chord` `1.4.0`; Node `>=22.19.0` ([README](https://github.com/earendil-works/pi/blob/35dfa757378bd7a8570670e99c2687bdd1039a06/packages/env/README.md)) | A Durable `ExecutionEnv` whose tools run on another machine over SSH through a small Rust daemon, while the Durable worker, storage and credentials stay local.                        |
| Rivet Sandbox Agent `sandbox-agent`                         | npm `0.5.4` (2026-10-27), Apache-2.0                                                                                                                                                                                               | HTTP server/client to drive Claude, Codex, OpenCode or Pi sessions in a sandbox; leaves durable storage and provisioning out of scope.                                                 |
| Happier, T3 Code, OpenBot/OpenDots/OpenMuse                 | Documentation-level review only (#1568 comment)                                                                                                                                                                                    | Self-hosted relays, remote-session UX and coworker templates; OpenBot family needs a CopilotKit Intelligence licence for conversations.                                                |

What Adea and the Control Plane already run:

- The device Pi host is the Control Plane `local-control-plane` pi-host,
  pinned by release (`apps/desktop`, "pin the device Pi host to
  workspace-v2.0.0", #1801) and supervised by the desktop shell (#1784, #1786).
  It composes Pi Durable `1.1.0` (patched) over SQLite.
- The device relay is Adea's own: Cloudflare Durable Object per device, sealed
  v2 envelopes, a primary-signed sender keyring and device-signed results
  (#1798, #1804, #1805, #1806, #1811, #1813, #1814).
- Native harness sessions (Codex, Claude, OpenCode) are driven by the
  desktop dev runtime and ACP adapters (`docs/specs/dev-runtime.md`).

## Decision

1. **The minimal Pi Durable integration is the one already built: one device
   Pi host per machine.** A VPS runs the same pinned host headless and enrolls
   as a device like a desktop. No extra worker, scheduler or remote execution
   environment is added to make a VPS work, because its agent is local to it.
2. **Do not adopt Pi Env now.** It moves tool execution to another machine
   while the worker stays put. That splits one agent across two machines, which
   the local-first rule ("one self-contained agent per machine, nothing pooled")
   rules out. It also needs Pi Durable `1.4.0` and Node `>=22.19.0`; the host
   runs `1.1.0`. Revisit only if a product decision asks one machine's Octy to
   act on another machine's files, and then prefer Pi Env over writing our own
   daemon.
3. **Do not adopt Cua Spaces in any form.** `cua-spacesd`, `cua-relay`,
   persistent agents, Keyvault and streaming are FSL-1.1-MIT, and Adea's relay
   and agent persistence already cover those roles under our own E2E design.
4. **Do not adopt the Cua SDK as a substrate.** It is a reasonable future
   _capability_ only: if Octy needs an isolated sandbox or VM for computer use
   on a machine, the MIT SDK lifecycle can be called from the device Pi host as
   a tool, with no Cua account (direct mode) and no `cua-spacesd`. Bundling Cua
   Driver needs a dependency audit first because of the AGPL-3.0-only model
   material it ships.
5. **Do not adopt Rivet Sandbox Agent, Happier, T3 Code or the OpenBot family.**
   Native harness control and the relay already exist; each would add a second
   session owner, relay or transcript store.

## Consequences

- No dependency, account, subscription or licence is added by this record.
- The remote-agent scope in M23 is the E2E relay remote control (#187) and its
  certification (#475). Neither depends on Cua or Pi Env.
- A future computer-use feature starts with a bounded spike: one MIT
  `@trycua/cua` sandbox launched by the device Pi host as a tool, account free,
  measured against the existing harness path, with Cua Driver gated on the
  licence audit.
- Upgrading the device host's Pi Durable to `1.4.0` is a separate Control Plane
  decision; this record neither requires nor blocks it.
