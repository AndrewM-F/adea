// What Adea's process tree holds, split by what each process is for, so the overview can say how
// much is the app itself and how much is the agents, servers and terminal programs it runs.
//
// The tree is the shell process, everything below it, and every proven launch with everything below
// it (machine-inventory.ts builds it). Each process is put in one component by the outermost
// process below the shell that names one: a dev server's children are the dev server's, an agent's
// tool processes are the agent's. The one exception is an agent started inside a terminal: it is
// counted as an agent, not as a terminal program. Herdr Core's own processes hold every terminal's
// program below them: those programs are terminals (or agents), and Core is only its own processes.
// Whatever names nothing is a helper of the app.
import { basename } from 'node:path'

import type {
  AdeaMemoryComponent,
  AdeaMemoryComponentName,
} from '../../../../../../packages/types/src/dev-runtime'

/** Components that are Adea itself, in display order. */
const APP_COMPONENTS: readonly AdeaMemoryComponentName[] = [
  'app',
  'window',
  'browser',
  'terminal_core',
  'pi_host',
  'helpers',
]
/** Components Adea runs for the person: agents, launches, terminal programs. */
const RUN_COMPONENTS: readonly AdeaMemoryComponentName[] = ['agents', 'launches', 'terminals']

const ADEA_APP_COMPONENTS: ReadonlySet<AdeaMemoryComponentName> = new Set(APP_COMPONENTS)

/** One process of the tree as the classifier needs it. */
type AdeaTreeProcess = Readonly<{
  pid: number
  ppid: number
  executableIdentity: string
  args?: string
}>

export type AdeaTreeInput = Readonly<{
  selfPid: number
  /** Every PID of the tree (the shell included). */
  tree: ReadonlySet<number>
  byPid: ReadonlyMap<number, AdeaTreeProcess>
  /** Live PIDs of Adea-proven launches. */
  owned: ReadonlySet<number>
  /** Processes running below an interactive shell inside the tree. */
  inTerminal: ReadonlySet<number>
  /** Interactive shell executable basenames. */
  shells: ReadonlySet<string>
  /** Whether a process is a recognized agent CLI. */
  isAgent: (process: AdeaTreeProcess) => boolean
}>

/** A Chromium helper process: `<App> Helper`, `<App> Helper (Renderer)`, `… (GPU)`, `… (Plugin)`. */
const HELPER_NAME = /\sHelper(\s\([^)]+\))?$/

function isChromeBrowser(process: AdeaTreeProcess): boolean {
  const name = basename(process.executableIdentity)
  if (name === 'chrome-headless-shell' || name === 'chrome-headless-shell.exe') return true
  if (process.executableIdentity.includes('Chrome for Testing')) return true
  return /(^|\s)--(remote-debugging-pipe|remote-debugging-port(=\S+)?|headless(=\S+)?)(\s|$)/.test(
    process.args ?? ''
  )
}

/** The component a process names by itself, or undefined when it names none. */
function ownComponent(
  process: AdeaTreeProcess,
  input: AdeaTreeInput
): AdeaMemoryComponentName | undefined {
  if (input.owned.has(process.pid)) return 'launches'
  if (input.isAgent(process)) return 'agents'
  const name = basename(process.executableIdentity).replace(/^-/, '')
  if (input.shells.has(name)) return 'terminals'
  if (name === 'herdr-core' || name === 'herdr-core.exe') return 'terminal_core'
  const args = process.args ?? ''
  if (/(^|[/\s])pi-host\.js(\s|$)/.test(args)) return 'pi_host'
  if (isChromeBrowser(process)) return 'browser'
  if (HELPER_NAME.test(name)) return 'window'
  return undefined
}

/** Each tree PID's component. */
export function classifyAdeaTree(input: AdeaTreeInput): Map<number, AdeaMemoryComponentName> {
  const own = new Map<number, AdeaMemoryComponentName | undefined>()
  const ownOf = (pid: number) => {
    if (!own.has(pid)) {
      const process = input.byPid.get(pid)
      own.set(pid, process ? ownComponent(process, input) : undefined)
    }
    return own.get(pid)
  }
  const out = new Map<number, AdeaMemoryComponentName>()
  for (const pid of input.tree) {
    if (pid === input.selfPid) {
      out.set(pid, 'app')
      continue
    }
    // The chain from this process up to (not including) the shell, or to the edge of the tree.
    const chain: number[] = []
    for (
      let cursor: number | undefined = pid, hops = 0;
      cursor !== undefined && cursor !== input.selfPid && input.tree.has(cursor) && hops < 64;
      hops += 1
    ) {
      chain.push(cursor)
      const parent: number | undefined = input.byPid.get(cursor)?.ppid
      cursor = parent !== undefined && parent !== cursor ? parent : undefined
    }
    let component: AdeaMemoryComponentName | undefined
    for (const member of chain.toReversed()) {
      const named = ownOf(member)
      // Herdr Core runs every terminal's program below its own processes (connect, serve, hold):
      // whatever runs there is the terminal's (or an agent's), never Core's.
      if (component === 'terminal_core' && named !== 'terminal_core') {
        component = named === 'agents' ? 'agents' : 'terminals'
        if (component === 'agents') break
        continue
      }
      if (!named) continue
      if (!component) component = named
      else if (component === 'terminals' && named === 'agents') component = 'agents'
      if (component !== 'terminals' && component !== 'terminal_core') break
    }
    if (!component && input.inTerminal.has(pid)) component = 'terminals'
    out.set(pid, component ?? 'helpers')
  }
  return out
}

export type AdeaMemorySummary = Readonly<{
  /** The whole tree. */
  totalBytes: number
  /** The app's own components (`ADEA_APP_COMPONENTS`). */
  appBytes: number
  components: AdeaMemoryComponent[]
}>

/** Sums each component's processes; components with no process are left out. */
export function summarizeAdeaMemory(
  classified: ReadonlyMap<number, AdeaMemoryComponentName>,
  bytesOf: (pid: number) => number
): AdeaMemorySummary {
  const totals = new Map<AdeaMemoryComponentName, { bytes: number; processes: number }>()
  for (const [pid, component] of classified) {
    const entry = totals.get(component) ?? { bytes: 0, processes: 0 }
    entry.bytes += bytesOf(pid)
    entry.processes += 1
    totals.set(component, entry)
  }
  const components: AdeaMemoryComponent[] = []
  let totalBytes = 0
  let appBytes = 0
  for (const component of [...APP_COMPONENTS, ...RUN_COMPONENTS]) {
    const entry = totals.get(component)
    if (!entry) continue
    const bytes = Math.floor(entry.bytes)
    totalBytes += bytes
    if (ADEA_APP_COMPONENTS.has(component)) appBytes += bytes
    components.push({ component, processCount: entry.processes, bytes: String(bytes) })
  }
  return { totalBytes, appBytes, components }
}
