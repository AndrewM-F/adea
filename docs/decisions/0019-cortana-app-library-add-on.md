# ADR 0019: Cortana is an opt-in App Library add-on

- Status: Accepted (owner decision 2026-09-16; recorded 2026-10-31)
- Date: 2026-10-31
- Scope: How Cortana (the first-party context and memory brain) reaches Adea
  users, how agents read its context and propose memories, and what stays
  true when it is absent. Resolves the decision part of #478. Cortana's side is
  cortana#2336 and its ADR 0010 and add-on contract.

## Context

Memory management is not table stakes for an agent development environment.
Agents run fully on the no-provider baseline, and the MVP never couples to
Cortana: onboarding never prompts for it, Adea certification has no Cortana
dependency, and the desktop bundle ships no Cortana process. The App Library
(#425) already distributes first-party surfaces under a compiled, fail-closed
activation contract. Adea's own workspace memory (ADR 0012) stays the built-in
memory; Cortana is an optional provider on top of it.

The architecture is local first: each machine (a desktop, or the user's VPS
running the same Local composition) runs its own agent stack. The hosted side
holds accounts, configuration, and relay brokering only.

## Decision

- **Distribution.** Cortana is the add-on entry `adea.addon.cortana` in the
  App Library. Add-ons are Library entries without a rail destination; the
  compiled add-on registry in `packages/workspace-ui/src/cortana-add-on.ts`
  lists the entry and the exact permissions its signed manifest requests. A
  catalog record cannot add, retarget, or widen an entry. Activation resolves
  in the same order as app entries: catalog-only, installation, trust,
  integrity (digest present, permissions identical), verified install plan,
  freshness.
- **Opt-in and removal.** Installing the add-on is the opt-in; the owner
  approves each permission. Cortana installs into the owner-only app data root
  (`addons/cortana`), never into the app bundle, and keeps all of its state
  there. Removing it deletes that directory and leaves no residue; the host
  offers Cortana's memory export first.
- **Context lane.** On the same machine, the co-located Control Plane reads
  ContextBundles from Cortana over loopback (`direct_local`). No Runtime
  Gateway, no broker hop, and no cloud round trip. One Agent HQ workspace maps
  to one owner-approved Cortana scope.
- **Memory writes.** Agents propose; the workspace owner approves in Agent HQ.
  The decision echoes the exact proposal digest the owner reviewed, comes from
  the Agent HQ approver identity (never the proposing agent), and only then
  does Cortana make one idempotent write. A write whose outcome is unknown
  waits in `reconciliation_required` until Cortana reports whether it landed;
  nothing re-applies it automatically.
- **Absence is normal.** Every Cortana outcome lets the agent turn continue.
  Only `ok` and `degraded` contribute context, and a degraded bundle is shown
  as degraded. Codes only the owner can fix (`unauthorized`, `incompatible`,
  `stale`, `ambiguous_write`) are surfaced, not retried in a loop.

## Consequences

- `cortanaContextDisposition`, `resolveAddOnActivation`, and the proposal
  helpers in `cortana-add-on.ts` are the Adea-side contract. The
  `CortanaMemoryProposals` review card is built and exported but not mounted;
  the Agent view thread places it in the Agent view approval area, shown only
  while the add-on is active.
- **Trust and compatibility.** `cortanaAddOnTrustedKey` is Adea's trust set for the add-on:
  the dedicated release key `cortana-addon-2026` and its raw Ed25519 public key in base64. The
  key stays empty until the Cortana release owner publishes it, and with no key every manifest is
  refused (`untrusted-key`). `cortanaAddOnCompatibility` is the cross-product compatibility row:
  product `Cortana`, `cortana.addon.v1`, `cortana.provider.v1`, `cortana.context.v1` and
  `cortana.memory-proposal.v1`. `verifyCortanaAddOn` is the host's install gate, in Cortana's
  order: manifest shape, compatibility pins, key trust, the Ed25519 signature over the manifest
  digest, then the artifact bytes against `artifact_digest`. Each Cortana release publishes the
  artifact and its signed manifest per platform at
  `https://adea.dev/releases/cortana/<tag>/cortana-addon-<tag>-<platform>` and `….addon.json`.
- Installing the add-on through the desktop host (fetching the signed
  artifact, supervising the optional `cortana` component, provisioning the
  Agent HQ approver credential, and registering Cortana with the co-located
  Control Plane) is host work that lands with the Pi Durable and release
  owners. Until then the entry resolves to `catalog-only` or `not-installed`
  and the baseline is unchanged.
- The certification lanes that moved out of #130 run in the Cortana
  repository (`tests/addon_certification.rs`), not in Adea's gates.
