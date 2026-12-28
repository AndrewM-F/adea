/** This computer's Roam as Settings shows it. */
export type RoamHostStatus = Readonly<{
  /** Whether this workspace's own chats may run in Roam here. */
  on: boolean
  /** Not needed yet: it is downloaded and started with `begin`. */
  waiting?: true
  state: 'off' | 'installing' | 'starting' | 'ready' | 'stopping' | 'failed'
  /** Why it failed: an install code (`offline`, `disk_full`, ...) or one of the start's own. */
  code?: string
  /** What an install is doing, with the size of its download. */
  phase?: 'checking' | 'downloading' | 'unpacking' | 'verifying'
  /** Downloaded so far; while unpacking, how much of the download is unpacked. */
  receivedBytes?: number
  totalBytes?: number
}>

/** `apply` follows the open workspace. Each answers with the status at once; the work goes on, so ask
 * again while it is under way. `begin` is the first need of Roam, and starts its download; it does
 * nothing once it began. */
export type RoamHostAction = 'status' | 'apply' | 'retry' | 'reinstall' | 'begin'
