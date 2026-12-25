import type { RoamVaultProblem } from './providers'

/** How hard a model thinks, in Roam's own levels. */
export type RoamModelThinking = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export type RoamSetupStep = 'provider' | 'model' | 'session'

export type RoamDefaultModel = Readonly<{
  provider: string
  model: string
  thinking: RoamModelThinking
}>

/** Where a person is in setting Roam up, read from Roam itself: nothing is kept beside it. */
export type RoamSetupStatus = Readonly<{
  workspace: string
  /** The provider list has been read in full. Until then an empty list says nothing. */
  ready: boolean
  /** New chats here are paid by the workspace, unless the person picks a model of their own. */
  workspacePays?: boolean
  providers: readonly Readonly<{ provider: string; name: string }>[]
  /** Why nothing saved on that computer opens now. An older bridge doesn't tell. */
  vault?: RoamVaultProblem | null
  /** The model new sessions start with. `offered` is false once its provider no longer has it. */
  model: (RoamDefaultModel & Readonly<{ offered: boolean }>) | null
  modelEditable: boolean
  /** The person's latest session here. */
  session: Readonly<{ workspace: string; name: string }> | null
  /** The tour's place, the same on every device. Null for a guest, who has no tour. */
  tour: Readonly<{ step: RoamSetupStep | null; finished: boolean }> | null
}>

export type RoamProviderModels = Readonly<{
  provider: string
  name: string
  models: readonly Readonly<{
    model: string
    name: string
    reasoning: boolean
    contextWindow: number
  }>[]
}>

type InPlace = Readonly<{ workspace?: string }>

export interface RoamSetupOps {
  'setup.status': { mode: 'watch'; input: InPlace; event: RoamSetupStatus }
  'setup.models': { mode: 'call'; input: InPlace; output: readonly RoamProviderModels[] }
  'setup.setModel': {
    mode: 'call'
    input: InPlace & Readonly<{ provider: string; model: string; thinking?: RoamModelThinking }>
    output: Readonly<{ model: RoamDefaultModel }>
  }
  /** Opens the person's latest session, or makes an empty one. `conflict`/`no_model` without a model. */
  'setup.openSession': {
    mode: 'call'
    input: InPlace
    output: Readonly<{ workspace: string; created: boolean }>
  }
  'setup.reach': { mode: 'call'; input: Readonly<{ step: RoamSetupStep }>; output: null }
  'setup.finish': { mode: 'call'; input: Readonly<Record<string, never>>; output: null }
}
