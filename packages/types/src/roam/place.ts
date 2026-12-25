import type { RoamCallOp, RoamWatchOp } from './core'

type Place = Readonly<{ workspace: string; name: string; kind: string }>

/** The place a workspace is mapped to, and who is signed in there. '' is the mapped place itself. */
export interface RoamPlaceOps {
  'roam.identity': RoamCallOp & {
    input: Readonly<Record<string, never>>
    output: Readonly<{ personId: string; signInId: string; owner: boolean }>
  }
  'roam.place': RoamCallOp & { input: Readonly<{ workspace: string }>; output: Place }
  'roam.watchPlace': RoamWatchOp & { input: Readonly<{ workspace: string }>; event: Place }
}
