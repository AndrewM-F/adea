import type { RoamPlaceOps } from './place'

export * from './core'
export type * from './place'

/** Every area's operations. An area adds its interface here once its bridge operations are joined. */
export type RoamOps = RoamPlaceOps
