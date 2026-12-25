// The MCP servers whose tools a Roam workspace's agents may use.
type InWorkspace = Readonly<{ workspace?: string }>
type OnServer = InWorkspace & Readonly<{ server: string }>

/** How a server is reached: over the web, or as a program Roam starts on its own computer. */
export type RoamMcpTransport =
  | Readonly<{ kind: 'http'; url: string }>
  | Readonly<{ kind: 'stdio'; command: string; args: readonly string[]; folder?: string }>

export type RoamMcpTool = Readonly<{ name: string; title: string; description: string }>

export type RoamMcpConnection = Readonly<{
  status: 'connecting' | 'connected' | 'signIn' | 'failed'
  /** Why, as a code. What the server itself wrote stays in Roam. */
  problem: Readonly<{ code: string; params: readonly unknown[] }> | null
  /** What it listed last; kept while it is not reached. */
  tools: readonly RoamMcpTool[]
  /** What its tools' names start with; empty for the server's own name. */
  alias: string
  /** Only for someone who may change it. */
  transport: RoamMcpTransport | null
  signedIn: boolean | null
  /** Another part of Roam decides its address and its sign-in. */
  managed: boolean
}>

export type RoamMcpServer = Readonly<{
  server: string
  name: string
  /** Where it is set, when that is above this workspace. */
  from: string | null
  enabled: boolean
  /** It comes from a settings file and is changed there. */
  configFile: boolean
  blocked: boolean
  /** None while it is off here. */
  connection: RoamMcpConnection | null
  can?: Readonly<{ configure: boolean; reconnect: boolean; signIn: boolean }>
}>

export type RoamMcpServers = Readonly<{ servers: readonly RoamMcpServer[] }>

export type RoamMcpSignIn =
  | Readonly<{
      state: 'working'
      attempt: string
      /** The page to open. */
      url: string | null
      /** Asked in case the browser cannot come back by itself. */
      prompt: Readonly<{ prompt: string; type: string }> | null
    }>
  | Readonly<{ state: 'signed_in' }>

/** Starting a program runs code on the computer, so the person approves the exact command first. */
type Approval = Readonly<{ allowProgram?: true }>

export interface RoamMcpOps {
  /** The only way to read them: the watch holds the connections it shows. */
  'mcp.watch': { mode: 'watch'; input: InWorkspace; event: RoamMcpServers }
  'mcp.add': {
    mode: 'call'
    input: InWorkspace & Approval & Readonly<{ name: string; transport: RoamMcpTransport }>
    output: Readonly<{ server: string }>
  }
  'mcp.configure': {
    mode: 'call'
    input: OnServer & Approval & Readonly<{ transport?: RoamMcpTransport; alias?: string }>
    output: null
  }
  'mcp.reconnect': { mode: 'call'; input: OnServer; output: null }
  /** Only for a server set above; one set here is removed instead. */
  'mcp.setEnabled': {
    mode: 'call'
    input: OnServer & Readonly<{ enabled: boolean }>
    output: null
  }
  'mcp.remove': { mode: 'call'; input: OnServer; output: null }
  /** One sign-in from start to end. Stopping the watch does not end it: call `mcp.cancelSignIn`. */
  'mcp.signIn': { mode: 'watch'; input: OnServer; event: RoamMcpSignIn }
  'mcp.answerSignIn': {
    mode: 'call'
    input: Readonly<{ prompt: string; value: string }>
    output: null
  }
  'mcp.cancelSignIn': { mode: 'call'; input: Readonly<{ attempt: string }>; output: null }
  'mcp.signOut': { mode: 'call'; input: OnServer; output: null }
}
