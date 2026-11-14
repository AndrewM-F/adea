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
  helpers in `cortana-add-on.ts` are the Adea-side contract. Threads mounts
  the `CortanaMemoryProposals` review card only while the desktop host offers
  `services.cortanaMemoryProposals`, which it does only while the add-on is
  active for the workspace.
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
- The desktop host (`apps/desktop/shell/src/cortana-add-on/`) verifies the
  signed release (an Ed25519 manifest signature under a compiled release key,
  then the artifact's SHA-256), installs its executable as `bin/cortana.exe` on
  Windows and `bin/cortana` on macOS/Linux under `addons/cortana` with
  owner-only permissions, writes Cortana's install record, `config.toml` and
  `state/lane.json` (one agent and one Agent HQ approver principal per
  workspace), and supervises `cortana serve --addon-root` as the optional
  `cortana` component of the M10 supervision engine. Tokens are minted per
  activation, held in memory, and reach Cortana through its environment; only
  their variable names are written. The Pi host is pointed at
  `/v1/provider/local/context` on loopback and, while the add-on runs, gets the
  workspace agent's raw token as the stdin secret `CORTANA_CONTEXT_TOKEN`. Agent HQ reads and decides
  proposals through the shell, which posts the decision as the approver and
  then applies an approval. Uninstall offers a memory export
  (`cortana memory export`) and then removes the whole root.
- The desktop gate (`cortana-add-on/artifact.ts`) runs the same checks in the
  same order on the files on disk, with Node's Ed25519 verifier, because the
  shell's main process does not load `workspace-ui`. Its `CORTANA_RELEASE_KEYS`
  holds the same published `cortana-addon-2026` key as `cortanaAddOnTrustedKey`,
  and a desktop test keeps the two equal.
- The gate is not only an install step. Every activation and every spawn the supervisor makes
  (including a restart after an unexpected exit) re-reads `manifest.json` and the installed
  binary and re-verifies the signature and the artifact digest, and refuses unless the result
  is the release the unsigned `install.json` names (same digest and version). Cortana itself
  does not verify at load, so this host check is the only one.
- Releases never go backwards. `<data>/desktop-state/cortana-add-on-floor.json` keeps the newest
  release this machine accepted (version and manifest digest). An install (also after an
  uninstall, since the floor lives outside the add-on root), an update, an activation and every
  spawn refuse a release older than the floor, or the floor's version with a different digest,
  so a replayed feed or an older signed release copied under the add-on root does not run. A
  successful install or committed update raises the floor, and so does an activation of an
  install made before the floor existed. An update raises it only once it commits, so an
  interrupted update can still restore the release it replaced. A floor that cannot be read
  refuses every release until it is removed.
- The App Library's Cortana entry installs through the shell. The shell reads the release's
  `release.json` (or, for the newest release, the channel pointer for the channel the app
  updates on, which copies it) from `https://adea.dev/releases/cortana/`, downloads the signed
  manifest and, on install, the artifact into a private temp directory, refuses any asset that
  is not listed or whose size or SHA-256 differs, and removes the temp files afterwards. The
  entry shows the manifest's permissions before install, and uninstall offers the memory
  export to a folder the owner picks before anything is removed. While the release key is
  unpublished, the entry says so and install fails closed as `untrusted_key`.
- Activating maps the window's workspace to a Cortana project the owner names (prefilled
  with Cortana's own `default` project, where its sources land unless the owner names
  another; Cortana's opaque-id rules). Only the project id crosses the
  bridge (`cortana_add_on_activate { projectId }`): the shell binds it to the workspace its
  own identity authorizes, derives the consumer scope digest (`sha256:` over the sorted-key
  JSON of consumer, workspace, project and ACL) and records the local account at the
  machine (`adea-owner-<accountId>`) as the approving principal, so a window can neither
  bind another workspace nor present a scope of its own. The same digest goes to Cortana's
  `state/lane.json` and to the Pi host. Other workspaces already mapped on the machine keep
  their lanes; mappings survive deactivate (`cortana_add_on_mapping` reads them back) and go
  with uninstall. No account is needed: the device-local Pi host gets the lane of the
  machine's own workspace, signed in or not. Every lifecycle step (activate, deactivate,
  update, uninstall) reconciles the Pi host, so it restarts on the new lane at once, and the
  Pi host also receives the mapping id (`CORTANA_CONTEXT_MAPPING_REF`): with it, agents get
  `propose_memory`, which submits a bounded `MemoryWriteProposal` as the workspace's agent
  principal. Agent HQ approves or rejects it as the approver principal; only an approved
  proposal is applied, through Cortana's idempotent write.
- The shell owns the Cortana process's lifetime. A quit by signal stops it (and the Pi host)
  in the signal handler itself, then the app's launcher; Cortana also receives
  `CORTANA_ADDON_PARENT_PID` and stops itself once that process is gone, so a shell that dies
  without its exit path never leaves Cortana serving.
- The certification lanes that moved out of #130 run in the Cortana
  repository (`tests/addon_certification.rs`), not in Adea's gates.

### In-place update failure safety

An update must observe the previous Cortana process exiting before copying its
store or replacing its release. A refused or unconfirmed stop returns
`stop_failed` and retains the supervisor, launch ownership and workspace access
for a later stop/update retry. Activation, deactivation and uninstall also stop
before changing process-owned state. An interrupted update journal is not
restored over a launch still retained by the host; confirm the stop first.

Creating the update journal is part of staging recovery. If writing it fails,
the installed release and store remain unchanged, staging is removed, and the
previously active release is restarted on its existing lanes before returning
`update_failed`.

Stopping also invalidates identity observations already in flight. An observation
may report an exit only for the same supervisor and launch generation it read,
so an old process's delayed result cannot restart a live replacement. Adapter
exceptions during stop are structured refusals too; ownership and the prior
observation schedule are retained for retry. If an observation has already begun
spawning a restart, stop waits for that launch and terminates it before releasing
its supervisor or changing the store.

Public asynchronous lifecycle operations are serialized through completion,
including activation's spawn and subsequent record/access writes. Update, stop,
deactivate, uninstall, resume and a second activation cannot drop the owner of
an activation still spawning. Synchronous install refuses with
`update_in_progress` while a lifecycle operation is pending; calls made during
an active update keep the same immediate refusal contract.
