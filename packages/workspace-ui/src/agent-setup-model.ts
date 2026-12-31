/*
 * Export setup and Import setup (adea#443): the service the Agents roster needs, and the words it
 * uses. Pure: the bundle contract and its checks live in `@adea-ai/types/agent-setup`.
 */
import type {
  AgentSetupAutomation,
  AgentSetupComponent,
  AgentSetupContext,
  AgentSetupIssue,
  AgentSetupItem,
  AgentSetupItemStatus,
  AgentSetupPlan,
  AgentSetupPreview,
  AgentSetupSource,
} from '@adea-ai/types/agent-setup'
import type { AgentSummary } from '@adea-ai/types'
import type { ApiAgentProfileView } from '@adea-ai/api-client'

import { OCTY_PROFILE_OPTION } from './agent-profile-options'

/** An automation as the host lists it, before the bundle's narrower step kinds are checked. */
export type SetupAutomationCandidate = Readonly<{
  builtIn?: true
  spec: Readonly<{ steps: readonly Readonly<{ kind: string }>[] }>
}>

/**
 * Whether an automation travels in a setup bundle: one a person wrote, whose steps are agent and
 * approval steps. The host's built-ins (the morning brief and check-ins, whose check steps run a
 * host's own checks, adea#446) come with every host and stay out of the bundle.
 */
export function exportableAutomation<T extends SetupAutomationCandidate>(
  automation: T
): automation is T & Readonly<{ spec: AgentSetupAutomation }> {
  return (
    !automation.builtIn &&
    automation.spec.steps.every((step) => step.kind === 'agent' || step.kind === 'approval')
  )
}

/**
 * What the roster needs to export and import a setup. `importing` is left out where this workspace
 * keeps no drafts (a signed-in workspace today), which hides Import setup.
 */
export type AgentSetupService = Readonly<{
  /** The configuration an export of this agent may read; never memory, history or grants. */
  source(agent: AgentSummary): Promise<AgentSetupSource>
  importing?: Readonly<{
    /** What this workspace offers, read under its own authority. */
    context(): Promise<AgentSetupContext>
    /** Makes the draft agent. The same request id answers the same draft. */
    createDraft(plan: AgentSetupPlan, requestId: string): Promise<AgentSummary>
    /** Saves one automation definition with no trust grant, so it cannot run. */
    saveAutomation(spec: AgentSetupAutomation): Promise<void>
    /** Turns a draft agent on, against the revision the person reviewed. */
    enable(agent: AgentSummary): Promise<void>
  }>
}>

export const AGENT_SETUP_COMPONENT_LABELS: Readonly<Record<AgentSetupComponent, string>> = {
  instructions: 'Instructions',
  profile: 'Profile and model',
  automations: 'Automations',
  notifications: 'Notifications',
}

export const AGENT_SETUP_STATUS_LABELS: Readonly<Record<AgentSetupItemStatus, string>> = {
  comes_over: 'Comes over',
  needs_setup: 'Needs setup',
  cannot_run: 'Can’t run here',
}

/** The reviewed parts a person can see, grouped by status and keeping the preview's order. */
export type AgentSetupItemGroups = Readonly<Record<AgentSetupItemStatus, readonly AgentSetupItem[]>>

/**
 * Splits the preview into the three status lists in one pass, skipping parts the person left out.
 * The dialog calls this once per checkbox press instead of filtering the whole list again for each
 * status (and for each reactive read of that status).
 */
export function groupAgentSetupItems(
  preview: AgentSetupPreview,
  kept: ReadonlySet<AgentSetupComponent>
): AgentSetupItemGroups {
  const groups: Record<AgentSetupItemStatus, AgentSetupItem[]> = {
    comes_over: [],
    needs_setup: [],
    cannot_run: [],
  }
  for (const item of preview.items) {
    if (item.component !== 'name' && !kept.has(item.component)) continue
    groups[item.status].push(item)
  }
  return groups
}

/** The toast for a refused file. It never repeats what the file held. */
export function agentSetupIssueMessage(issues: readonly AgentSetupIssue[]): string {
  const code = issues[0]?.code
  switch (code) {
    case 'too_large':
      return 'That setup is too large to import.'
    case 'unsupported_version':
      return 'That setup is from a newer ADEA. Update ADEA, then try again.'
    case 'disallowed_content':
      return 'That setup holds a secret, a local path, code or hidden characters. Nothing was imported.'
    case 'unknown_field':
    case 'invalid':
      return 'That setup has parts ADEA can’t read. Nothing was imported.'
    default:
      return 'That file isn’t an ADEA setup.'
  }
}

/** The toast after an export that had to leave a picked part out. */
export function agentSetupWithheldMessage(withheld: readonly AgentSetupComponent[]): string {
  const names = withheld.map((component) => AGENT_SETUP_COMPONENT_LABELS[component])
  return `Left out ${names.join(' and ')}: it held a secret, a local path, code or hidden characters.`
}

/** What the service needs of the workspace; each is the existing client or host call. */
export type AgentSetupDeps = Readonly<{
  /** An agent's own model and effort. Its skills stay here: their ids mean nothing elsewhere. */
  profile?: Readonly<{ read(agentId: string): Promise<Pick<ApiAgentProfileView, 'settings'>> }>
  /** This workspace's automations, where this machine's host serves them. */
  automations?: Readonly<{
    available(): Promise<boolean>
    /** The host's automations; only those `exportableAutomation` keeps go in a bundle. */
    list(): Promise<readonly SetupAutomationCandidate[]>
    save(spec: AgentSetupAutomation): Promise<unknown>
  }>
  /** Left out where this workspace keeps no drafts. */
  drafts?: Readonly<{
    create(
      input: Readonly<{
        name: string
        roleSummary?: string
        profileId: string
        profileVersion: string
        draft: true
      }>,
      idempotencyKey: string
    ): Promise<AgentSummary>
    enable(agentId: string, expectedRevision: number): Promise<unknown>
  }>
}>

/**
 * The roster's setup service over existing calls. An export reads the agent's own fields and, for
 * the lead, this machine's automations as definitions; an import makes the agent as a draft and
 * saves each kept automation with no approval, so nothing it brought can run until the person turns
 * it on through the existing controls.
 */
export function createAgentSetupService(deps: AgentSetupDeps): AgentSetupService {
  const automationsAvailable = () =>
    deps.automations ? deps.automations.available().catch(() => false) : Promise.resolve(false)
  const drafts = deps.drafts
  return {
    async source(agent) {
      let automations: AgentSetupAutomation[] | undefined
      if (agent.isWorkspaceLead && deps.automations && (await automationsAvailable())) {
        const hosted = await deps.automations.list()
        automations = []
        for (const automation of hosted)
          if (exportableAutomation(automation)) automations.push(automation.spec)
      }
      const own =
        agent.profileSettings && deps.profile
          ? (await deps.profile.read(agent.id)).settings
          : undefined
      return {
        name: agent.name,
        instructions: agent.roleSummary ?? null,
        profile: {
          id: agent.profile.id,
          version: agent.profile.version,
          ...(own?.model ? { model: own.model.providerModel } : {}),
          ...(own?.effort ? { effort: own.effort } : {}),
        },
        ...(automations?.length ? { automations } : {}),
      }
    },
    ...(drafts
      ? {
          importing: {
            async context() {
              return {
                profiles: [OCTY_PROFILE_OPTION],
                fallbackProfile: OCTY_PROFILE_OPTION,
                automations: await automationsAvailable(),
                notifications: false,
              }
            },
            createDraft: (plan, requestId) =>
              drafts.create(
                {
                  name: plan.name,
                  ...(plan.roleSummary ? { roleSummary: plan.roleSummary } : {}),
                  profileId: plan.profile.profileId,
                  profileVersion: plan.profile.profileVersion,
                  draft: true,
                },
                requestId
              ),
            async saveAutomation(spec) {
              if (!deps.automations) throw new Error('automations_unavailable')
              await deps.automations.save(spec)
            },
            async enable(agent) {
              await drafts.enable(agent.id, agent.revision ?? 1)
            },
          },
        }
      : {}),
  }
}
