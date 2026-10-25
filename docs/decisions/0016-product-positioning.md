# ADR 0016: Adea and Octy product positioning

- Status: Accepted
- Date: 2026-10-25
- Scope: Product names, roles, and proposed consumer mobile/web direction. This
  does not change implementation, runtime architecture, repository ownership,
  or acceptance status.

## Decision

- **Adea** is the company name. Its core product is **The Adea ADE**, a direct
  development workspace.
- **Octy** is Adea's mascot and the user-facing personal assistant and lead
  agent powering Pi Durable. Octy coordinates work and agents. The octopus
  metaphor explains orchestration; it does not define a fixed count of workers,
  agents, or concurrent tasks.
- The proposed consumer mobile and web direction is **Octy-first**: users
  delegate conversationally to Octy instead of administering the full ADE
  remotely. This is planned product direction, not a claim that this interface
  or full remote ADE administration is delivered.
- **Cortana remains an independent product and context provider.** This decision
  does not rename, absorb, replace, or subordinate it.
- OpenAI's Codex and Dots are explanatory category analogies only. They imply no
  OpenAI affiliation or equivalent-feature claim.

## Consequences

- Product documentation distinguishes the Adea company/core ADE from Octy's
  mascot and assistant role.
- Product labels do not establish Pi Durable native, device, live-model, or
  end-to-end acceptance. The current implementation and acceptance evidence
  remain documented in
  [workspace lead product composition](../architecture/pi-lead-product-composition.md).
- The proposal makes no runtime rename or worker-topology decision.
