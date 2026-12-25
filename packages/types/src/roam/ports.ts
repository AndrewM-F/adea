/** Port previews, as the bridge's `ports.*` operations carry them (plugins roam-bridge/ops/ports.ts).
 * There is no operation that makes a preview public. */

export type PortPreview = Readonly<{
  forward: string
  port: number
  name: string
  public: boolean
  /** How it was opened here; null when it was made on the machine by hand. */
  opened:
    | Readonly<{ kind: 'person'; person: string }>
    | Readonly<{ kind: 'agent'; session: string }>
    | null
  /** Null while its carrier does not know its address yet. */
  url: string | null
  publicUrl: string | null
}>

export type PortMachineStatus =
  | Readonly<{ kind: 'ready' }>
  | Readonly<{
      kind: 'unavailable'
      problem: Readonly<{ message: Readonly<{ namespace: string; key: string }>; details: string }>
    }>
  /** This kind of machine never forwards a port. */
  | Readonly<{ kind: 'none' }>

export type PortMachine = Readonly<{
  machine: string
  name: string
  /** Whether this person may work on the machine. */
  use: boolean
  /** Roam is away: the list is what it was. */
  stale: boolean
  status: PortMachineStatus
  forwards: readonly PortPreview[]
}>

export type PortsEvent =
  | (Readonly<{ kind: 'machine' }> & PortMachine)
  | Readonly<{ kind: 'gone'; machine: string }>
  /** `reset` starts over: machines told before no longer hold. A watch begins with it. */
  | Readonly<{ kind: 'access'; live: boolean; ports: string; manage: boolean; reset?: true }>

type Machine = { workspace: string; ports: string; machine: string }

export interface RoamPortsOps {
  'ports.watchPorts': { mode: 'watch'; input: { workspace: string }; event: PortsEvent }
  /** Always private. */
  'ports.open': {
    mode: 'call'
    input: Machine & { port: number; name?: string }
    output: PortPreview
  }
  'ports.makePrivate': { mode: 'call'; input: Machine & { forward: string }; output: PortPreview }
  'ports.close': { mode: 'call'; input: Machine & { forward: string }; output: null }
}
