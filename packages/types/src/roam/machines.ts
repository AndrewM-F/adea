// The machines a Roam workspace works on, and where each conversation works.
type Empty = null
type InWorkspace = Readonly<{ workspace?: string }>
type InSession = Readonly<{ session: string; conversation?: string }>

export type RoamMachine = Readonly<{
  machine: string
  name: string
  kind: 'device' | 'ssh' | 'other'
  /** `use`: the person may work on it. `read`: they only see it. */
  access: 'use' | 'read' | 'none'
  /** Whether agents may work on it here. */
  agentsWork: boolean
  /** As Roam last found it; a dropped connection shows only when it is next used. */
  status: 'ready' | 'unavailable'
  /** Set above this workspace, so it is not changed here. */
  inherited: boolean
  canEdit: boolean
}>

export type RoamFolder = Readonly<{ machine: string; folder: string }>

/** Where a conversation works. A machine that is gone stays named; nothing takes its place. */
export type RoamLocation =
  | Readonly<{ kind: 'none' }>
  | Readonly<{
      kind: 'machine'
      machine: string
      folder: string
      name: string | null
      state: 'ready' | 'unavailable' | 'denied' | 'missing'
    }>

export type RoamStartsAt = Readonly<{ inherited: boolean }> &
  (RoamLocation | Readonly<{ kind: 'scratch'; machine: string | null }>)

export type RoamSshAddress = Readonly<{ host: string; port?: number; user?: string }>
export type RoamHostKey = Readonly<{ key: string; type: string; fingerprint: string }>
export type RoamSshDetail = Readonly<{
  address: RoamSshAddress
  signIn: 'password' | 'managed' | 'pasted' | 'system'
  hostKeys: readonly Readonly<{ type: string; fingerprint: string }>[]
  problem: string | null
}>

export interface RoamMachineOps {
  'machines.list': { mode: 'call'; input: InWorkspace; output: readonly RoamMachine[] }
  'machines.watch': { mode: 'watch'; input: InWorkspace; event: readonly RoamMachine[] }
  'machines.location': { mode: 'call'; input: InSession; output: RoamLocation }
  'machines.watchLocation': { mode: 'watch'; input: InSession; event: RoamLocation }
  'machines.select': {
    mode: 'call'
    input: InSession & Readonly<{ location: RoamFolder | null; retry?: boolean }>
    output: RoamLocation
  }
  'machines.startsAt': { mode: 'call'; input: InWorkspace; output: RoamStartsAt }
  'machines.setStartsAt': {
    mode: 'call'
    input: InWorkspace &
      Readonly<{
        location:
          | Readonly<{ kind: 'folder'; location: RoamFolder }>
          | Readonly<{ kind: 'scratch'; machine: string }>
      }>
    output: Empty
  }
  'machines.sshHostKeys': {
    mode: 'call'
    input: Readonly<{ address: RoamSshAddress }>
    output: readonly RoamHostKey[]
  }
  'machines.sshAdd': {
    mode: 'call'
    input: InWorkspace &
      Readonly<{
        name: string
        address: RoamSshAddress
        hostKeys: readonly string[]
        identityFile?: string
      }>
    output: Readonly<{ machine: string }>
  }
  'machines.sshDetail': {
    mode: 'call'
    input: InWorkspace & Readonly<{ machine: string }>
    output: RoamSshDetail
  }
  'machines.sshMove': {
    mode: 'call'
    input: InWorkspace &
      Readonly<{ machine: string; address: RoamSshAddress; hostKeys: readonly string[] }>
    output: Empty
  }
  'machines.sshRemove': {
    mode: 'call'
    input: InWorkspace & Readonly<{ machine: string }>
    output: Empty
  }
}
