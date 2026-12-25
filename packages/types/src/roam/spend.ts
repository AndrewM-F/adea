// What a person's own model account spent in this workspace's Roam sessions, next to the limit they
// set. The limit is soft: a request already at the model finishes and is paid, so it can be overshot.
import type { RoamCallOp, RoamWatchOp } from './core'

export type RoamSpend = Readonly<{
  capUsd: number
  spentUsd: number
  /** Tokens of models without a known price. They are not in `spentUsd`. */
  unpricedTokens: number
  /** `counting` until everything done while the app was away is added. */
  state: 'counting' | 'open' | 'reached'
}>

type Nothing = Readonly<Record<string, never>>

export interface RoamSpendOps {
  'spend.state': RoamCallOp & { input: Nothing; output: RoamSpend }
  'spend.watch': RoamWatchOp & { input: Nothing; event: RoamSpend }
}
