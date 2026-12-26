/** This computer's Roam as Settings shows it. */
export type RoamHostStatus = Readonly<{
  /** Whether this workspace's own chats run in Roam: turned on, and on the person's own account. */
  on: boolean
  /** Nobody chose here, and this is the computer's own workspace: Roam counts as turned on. It is
   * downloaded and `on` only after `begin`. */
  byDefault?: true
  state: 'off' | 'installing' | 'starting' | 'ready' | 'stopping' | 'failed'
  /** Why it failed: an install code (`offline`, `disk_full`, ...) or one of the start's own. */
  code?: string
  /** What an install is doing, with the size of its download. */
  phase?: 'checking' | 'downloading' | 'unpacking' | 'verifying'
  receivedBytes?: number
  totalBytes?: number
}>

/** `apply` follows the saved `roamRuntime` preference. Each answers with the status at once; the
 * work goes on, so ask again while it is under way. `begin` is the first need of a Roam that is on by
 * default, and starts its download; it does nothing where the person chose, or once it began. */
export type RoamHostAction = 'status' | 'apply' | 'retry' | 'reinstall' | 'begin'
