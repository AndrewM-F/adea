// What reaches the agents' prompt in a Roam workspace: written instructions, and files.
type InWorkspace = Readonly<{ workspace?: string }>
type OnInstructions = InWorkspace & Readonly<{ instructions: string }>

export type RoamInstructions = Readonly<{
  instructions: string
  name: string
  /** Where they are set, when that is above this workspace. */
  from: string | null
  enabled: boolean
  /** None while they are off here. */
  text: string | null
  canEdit: boolean
}>

export type RoamPromptSwitches = Readonly<{
  /** AGENTS.md: beside Roam's own settings, in the home folder of the machine, in the working folder. */
  agentsFiles: Readonly<{ serverGlobal: boolean; machineGlobal: boolean; workingFolder: boolean }>
  skills: Readonly<{ user: boolean; project: boolean }>
  /** Reusable prompts. One is filled in only when a person picks it. */
  templates: Readonly<{ user: boolean; project: boolean }>
}>
export type RoamPromptFilesName = keyof RoamPromptSwitches

export type RoamPromptFiles<Name extends RoamPromptFilesName = RoamPromptFilesName> = Readonly<{
  from: string | null
  /** Set right here over what applies from above. */
  override: boolean
  switches: RoamPromptSwitches[Name]
}>

export type RoamPrompts = Readonly<{
  /** In the order the agents get them. */
  instructions: readonly RoamInstructions[]
  files: Readonly<{ [Name in RoamPromptFilesName]: RoamPromptFiles<Name> | null }>
}>

/** The prompt an agent has now, as it was sent. */
export type RoamEffectivePrompt = Readonly<{
  conversation: string
  text: string
  sections: readonly Readonly<{ key: string; text: string }>[]
  tools: readonly string[]
  /** How often it changed since it was last sent whole. */
  changes: number
}>

export interface RoamPromptOps {
  'prompts.list': { mode: 'call'; input: InWorkspace; output: RoamPrompts }
  'prompts.watch': { mode: 'watch'; input: InWorkspace; event: RoamPrompts }
  /** None before the first request. */
  'prompts.effective': {
    mode: 'call'
    input: Readonly<{ session: string; conversation?: string }>
    output: RoamEffectivePrompt | null
  }
  'prompts.addInstructions': {
    mode: 'call'
    input: InWorkspace & Readonly<{ name: string; text: string }>
    output: Readonly<{ instructions: string }>
  }
  'prompts.setInstructions': {
    mode: 'call'
    /** `was` is the text the edit started from; `conflict` when it changed meanwhile. */
    input: OnInstructions & Readonly<{ text: string; was: string }>
    output: null
  }
  /** Only for instructions set above; ones set here are removed instead. */
  'prompts.setEnabled': {
    mode: 'call'
    input: OnInstructions & Readonly<{ enabled: boolean }>
    output: null
  }
  'prompts.removeInstructions': { mode: 'call'; input: OnInstructions; output: null }
  'prompts.setFiles': {
    mode: 'call'
    input: InWorkspace &
      Readonly<{ files: RoamPromptFilesName; switches: Readonly<Record<string, boolean>> }>
    output: null
  }
  /** Back to what applies from above. */
  'prompts.clearFiles': {
    mode: 'call'
    input: InWorkspace & Readonly<{ files: RoamPromptFilesName }>
    output: null
  }
}
