export type RoamModelTool = 'images' | 'classifiers'

export type RoamModelToolsStatus = Readonly<{
  available: boolean
  /** The switches come from the workspace above. Changing one here gives this place its own. */
  inherited: boolean
  editable: boolean
  on: readonly RoamModelTool[]
  /** The names of the models each tool can use here. Absent when Roam did not tell. */
  models?: Readonly<Record<RoamModelTool, readonly string[]>>
}>

type InPlace = Readonly<{ workspace?: string }>
type Switched = Readonly<{ on: readonly RoamModelTool[] }>

/** Tools that let agents call other models on the person's own provider key. */
export interface RoamModelToolsOps {
  'modelTools.status': { mode: 'watch'; input: InPlace; event: RoamModelToolsStatus }
  /** Starts paid work later on, so it needs the authority to run it: `refused` without. */
  'modelTools.enable': {
    mode: 'call'
    input: InPlace & Readonly<{ tool: RoamModelTool }>
    output: Switched
  }
  'modelTools.disable': {
    mode: 'call'
    input: InPlace & Readonly<{ tool: RoamModelTool }>
    output: Switched
  }
}
