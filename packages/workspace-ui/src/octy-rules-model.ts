// Octy's standing rules (#448): the steps an agent may take without asking. Each rule is a grant
// the Control Plane keeps under its own tool policy authority (control-plane
// `StandingRuleAuthority`); this is the shape the app reads and the checks it makes before asking
// the Control Plane, which checks again and decides. Rules are read when an action is admitted, so
// automations and follow-ups meet the rules as they are when they run, not when they were set up.

/** What always asks, whatever the rules say. The Control Plane holds the same list. */
export const ALWAYS_ASK_CLASSES = [
  'payments',
  'credentials',
  'production',
  'messages_to_others',
] as const
export type AlwaysAskClass = (typeof ALWAYS_ASK_CLASSES)[number]

/** The always-ask list as the Rules section says it. */
export const ALWAYS_ASK_SUMMARY =
  'Payments, sign-ins and credentials, production changes, and messages sent to other people.'

/** One standing rule, as the Control Plane lists it. */
export type OctyRule = Readonly<{
  ruleId: string
  /** The tool or connector (`gitlab`, `google-calendar`). */
  tool: string
  /** The operation on it (`merge-request.create-draft`). */
  action: string
  /** `*`, an exact scope (`project:adea`), or a prefix ending in `*`. */
  scope: string
  /** What the person reads ("Open draft merge requests in adea"). */
  label: string
  source: 'approval' | 'settings'
  createdAt: string
  revision: number
  revokedAt?: string
}>

/** What a new rule names; an approval's Always allow proposes one. */
export type OctyRuleDraft = Readonly<{
  tool: string
  action: string
  scope: string
  label: string
}>

/**
 * The rule an approval proposes for its Always allow, and the words on the button ("draft MRs in
 * adea"). Absent, the approval offers Allow once and Deny only.
 */
export type OctyRuleProposal = OctyRuleDraft &
  Readonly<{
    /** The button's scope words: "Always allow draft MRs in adea". */
    short: string
    /** The class the tool declares for this action, when it is one that always asks. */
    alwaysAsk?: AlwaysAskClass
  }>

/** Whose rules: the workspace, and the agent by the Control Plane profile it runs. */
export type OctyRulesAgent = Readonly<{ workspaceId: string; profileId: string }>

/**
 * The workspace's rules client: the Control Plane on the machine that runs the agent
 * (`/v1/standing-rules/*`). Every call fails with an Error whose message is a diagnostic code.
 */
export type OctyRulesService = Readonly<{
  /** Whether this machine's host keeps rules; false hides the Rules section and Always allow. */
  available(workspaceId: string): Promise<boolean>
  list(agent: OctyRulesAgent): Promise<readonly OctyRule[]>
  grant(agent: OctyRulesAgent, rule: OctyRuleDraft, sourceApprovalId?: string): Promise<OctyRule>
  edit(
    agent: OctyRulesAgent,
    ruleId: string,
    change: Readonly<{ scope: string; label: string; expectedRevision: number }>
  ): Promise<OctyRule>
  revoke(agent: OctyRulesAgent, ruleId: string): Promise<OctyRule>
}>

const SLUG = /^[a-z][a-z0-9._-]{0,127}$/
const SCOPE = /^(\*|[a-z][a-z0-9._-]*:([^\s*]+\*?|\*))$/

const WORDS: ReadonlyArray<readonly [AlwaysAskClass, RegExp]> = [
  [
    'payments',
    /(^|[._-])(pay|payment|payments|purchase|buy|charge|checkout|refund|subscribe|invoice|transfer)([._-]|$)/,
  ],
  [
    'credentials',
    /(^|[._-])(credential|credentials|secret|secrets|password|token|tokens|login|sign-in|signin|oauth|api-key|key-create|key-rotate)([._-]|$)/,
  ],
  ['production', /(^|[._-])(deploy|release|promote|rollback|prod|production|migrate)([._-]|$)/],
  [
    'messages_to_others',
    /(^|[._-])(send|reply|forward|post|invite|share|publish|comment|message|notify|dm)([._-]|$)/,
  ],
]

/**
 * The always-ask class of an action, read the way the Control Plane reads it: the tool's own
 * declaration, then a production environment scope, then the action's and tool's names.
 */
export function alwaysAskClassOf(
  action: Readonly<{ tool: string; action: string; scope: string; alwaysAsk?: AlwaysAskClass }>
): AlwaysAskClass | undefined {
  if (action.alwaysAsk) return action.alwaysAsk
  if (/(^|[:/])(env|environment):(prod|production)(\/|$)/.test(action.scope)) return 'production'
  for (const [kind, words] of WORDS) if (words.test(action.action)) return kind
  for (const [kind, words] of WORDS)
    if (kind !== 'messages_to_others' && words.test(action.tool)) return kind
  return undefined
}

/** Why a draft cannot be a rule, in the words a toast shows; undefined when it can. */
export function ruleDraftProblem(draft: OctyRuleDraft): string | undefined {
  if (!SLUG.test(draft.tool) || !SLUG.test(draft.action)) return 'Name the tool and the action.'
  if (!SCOPE.test(draft.scope)) return 'Scope looks like project:adea, or * for anywhere.'
  if (!draft.label.trim() || draft.label.length > 160) return 'Describe the rule in a few words.'
  if (alwaysAskClassOf(draft)) return 'Octy always asks for this, so it can’t be a rule.'
  return undefined
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * The button's words for the rule Always allow grants. The scope is what the grant covers, so the
 * words say it whenever the host's own do not: a rule for any place, or for one they leave out.
 * The host says "type into a terminal here" for a whole machine, which reads as the one terminal
 * being asked about, while the rule covers them all (adea#448).
 */
export function ruleButtonWords({
  short,
  scope,
}: Pick<OctyRuleProposal, 'short' | 'scope'>): string {
  // After "Always allow" the words read as an activity: "typing into any terminal on this machine".
  const words = short.replace(/^type into /, 'typing into ')
  if (scope === '*') return `${words} (anywhere)`
  const colon = scope.indexOf(':')
  const kind = scope.slice(0, colon)
  const place = scope.slice(colon + 1)
  if (place === '*') return `${words} (any ${kind})`
  if (place.endsWith('*')) return `${words} (any ${kind} starting with ${place.slice(0, -1)})`
  if (kind === 'machine' && words.endsWith(' here'))
    return `${words.slice(0, -' here'.length).replace(' a terminal', ' any terminal')} on this machine`
  const named = words.toLowerCase().endsWith(` in ${place.toLowerCase()}`)
  return named ? words : `${words} (${scope})`
}

/** The rule an `approval.requested` payload proposes, if it carries a valid one. */
export function ruleProposalOf(payload: unknown): OctyRuleProposal | undefined {
  if (!isRecord(payload) || !isRecord(payload.standingRule)) return undefined
  const { tool, action, scope, label, short, alwaysAsk } = payload.standingRule
  if (
    typeof tool !== 'string' ||
    typeof action !== 'string' ||
    typeof scope !== 'string' ||
    typeof label !== 'string' ||
    typeof short !== 'string' ||
    !short.trim() ||
    short.length > 80
  )
    return undefined
  const declared =
    typeof alwaysAsk === 'string' && (ALWAYS_ASK_CLASSES as readonly string[]).includes(alwaysAsk)
      ? (alwaysAsk as AlwaysAskClass)
      : undefined
  const proposal: OctyRuleProposal = {
    tool,
    action,
    scope,
    label,
    short: short.trim(),
    ...(declared ? { alwaysAsk: declared } : {}),
  }
  // An always-ask action proposes nothing to keep: the card offers Allow once and Deny.
  const kind = alwaysAskClassOf(proposal)
  if (kind) return { ...proposal, alwaysAsk: kind }
  return ruleDraftProblem(proposal) ? undefined : proposal
}

/** Octy's recommendation on an approval ("Recommended: allow. It only writes a new branch."). */
export function recommendationOf(payload: unknown): string | undefined {
  if (!isRecord(payload) || !isRecord(payload.recommendation)) return undefined
  const { decision, reason } = payload.recommendation
  if (decision !== 'allow' && decision !== 'deny') return undefined
  const why = typeof reason === 'string' ? reason.trim().slice(0, 200) : ''
  return `Recommended: ${decision}.${why ? ` ${why}` : ''}`
}

const TOOL_NAMES: Readonly<Record<string, string>> = {
  gitlab: 'GitLab',
  github: 'GitHub',
  gmail: 'Gmail',
  'google-calendar': 'Google Calendar',
  'google-drive': 'Google Drive',
  slack: 'Slack',
  'octy-machines': 'Machines',
}

/** A tool's name as people say it. */
export function toolName(tool: string): string {
  return TOOL_NAMES[tool] ?? tool.charAt(0).toUpperCase() + tool.slice(1).replaceAll('-', ' ')
}

/** A rule's second line: the tool, and where the rule came from. */
export function ruleDetail(rule: OctyRule, locale?: string): string {
  if (rule.source !== 'approval') return toolName(rule.tool)
  const day = new Date(rule.createdAt)
  const date = Number.isNaN(day.getTime())
    ? ''
    : `, ${day.toLocaleDateString(locale, { month: 'short', day: 'numeric' })}`
  return `${toolName(rule.tool)} · added from an approval${date}`
}
