// What an agent asks of one of the workspace's machines, in the words its person decides on: the
// approval card's prompt, and the standing rule that Always allow makes of it.
export type RoamMachineRun = Readonly<{
  machineId: string
  operation: string
  body: Readonly<Record<string, unknown>>
}>

const OPERATION_WORDS: Readonly<Record<string, string>> = {
  'peer.terminal.write': 'Type into a terminal',
  'dev.session.create': 'Start a Dev session',
  'dev.session.launchHarness': 'Start an agent in a Dev session',
  'dev.session.launchDefault': 'Start an agent in a Dev session',
  'dev.session.resumeHarness': 'Resume an agent in a Dev session',
  'dev.session.followUps': 'Send a follow-up to a Dev session',
  'dev.session.steer': 'Steer a running Dev session',
  'dev.terminal.create': 'Open a terminal',
  'dev.files.write': 'Save a file',
  'dev.git.commit': 'Commit changes',
  'dev.worktree.create': 'Create a worktree',
}

/** The words a rule's button and list use for one operation ("Save a file"). */
function machineRunWords(operation: string): string {
  return (
    (Object.hasOwn(OPERATION_WORDS, operation) && OPERATION_WORDS[operation]) || `Run ${operation}`
  )
}

/** The most an `approval.requested` prompt carries, in UTF-16 units and in JSON bytes alike. */
const PROMPT_MAX = 4_096
/** Room kept for the words that say how much of a longer prompt is missing. */
const PROMPT_CUT_NOTE_MAX = 80

/**
 * The body fields the prompt shows, for each change Octy may ask a machine for (tier
 * `operate` of `PEER_DEV_OPERATIONS`). A field left out here is named in the prompt as not
 * shown, and an operation left out has none of its fields shown: either way the approval admits
 * that one call and offers no standing rule. Left out on purpose: what a machine refuses to Octy
 * or runs only for a paired machine (permission answers, pushes and pull requests, Roam, folder
 * sync, previews, placement).
 */
const SHOWN_FIELDS: ReadonlyMap<string, readonly string[]> = new Map(
  Object.entries({
    'peer.terminal.write': ['terminalId', 'text', 'data'],
    'dev.files.stat': ['path', 'worktreeId'],
    'dev.files.read': ['path', 'worktreeId', 'offset', 'length'],
    'dev.files.list': ['path', 'worktreeId', 'includeHidden', 'limit', 'cursor'],
    'dev.files.find': ['query', 'worktreeId', 'limit'],
    'dev.files.search': ['query', 'worktreeId', 'globs', 'limit', 'cursor'],
    'dev.files.write': ['path', 'worktreeId', 'eolPolicy', 'text', 'content'],
    'dev.git.status': ['worktreeId', 'limit', 'cursor'],
    'dev.git.watch': ['worktreeId'],
    'dev.git.diff': ['worktreeId', 'mode', 'ref', 'path', 'limit', 'cursor'],
    'dev.git.history': ['worktreeId', 'ref', 'limit', 'cursor'],
    'dev.git.stage': ['worktreeId', 'paths'],
    'dev.git.unstage': ['worktreeId', 'paths'],
    'dev.git.commit': ['worktreeId', 'sign', 'message'],
    'dev.project.browse': ['partialPath', 'remotes'],
    'dev.project.authorizeRoot': ['absolutePath', 'label'],
    'dev.project.import': ['projectId', 'rootBookmarkId', 'preferredRuntimeNodeId'],
    'dev.worktree.create': [
      'branchName',
      'baseRef',
      'projectId',
      'repoId',
      'destinationName',
      'includePlanDigest',
      'bootstrapWorkflowId',
    ],
    'dev.session.create': [
      'projectId',
      'repoId',
      'worktreeId',
      'taskId',
      'agentProfileId',
      'agentProfileVersion',
      'harnessInstallationId',
      'executionMode',
      'access',
    ],
    'dev.session.rename': ['displayName', 'runtimeSessionId'],
    'dev.session.archive': ['runtimeSessionId', 'reason'],
    'dev.session.unarchive': ['runtimeSessionId'],
    'dev.session.delete': ['runtimeSessionId'],
    'dev.session.launchDefault': [
      'runtimeSessionId',
      'agentProfileId',
      'agentProfileVersion',
      'modelId',
      'effort',
      'attachTerminal',
      'initialPrompt',
    ],
    'dev.session.launchHarness': [
      'runtimeSessionId',
      'harnessInstallationId',
      'agentProfileId',
      'agentProfileVersion',
      'modelId',
      'effort',
      'attachTerminal',
      'alongside',
      'resumeFromHarnessRunId',
      'providerProfileId',
      'initialPrompt',
    ],
    'dev.session.resumeHarness': ['runtimeSessionId', 'harnessRunId'],
    'dev.session.sleep': ['runtimeSessionId', 'harnessRunId', 'reason', 'idleAfterMs'],
    'dev.session.wake': ['runtimeSessionId', 'fresh'],
    'dev.session.followUps': ['action', 'runtimeSessionId', 'messageId', 'messageIds', 'text'],
    'dev.session.steer': ['action', 'mode', 'runtimeSessionId', 'text'],
    'dev.sandbox.guest': [
      'read',
      'path',
      'query',
      'mode',
      'ref',
      'runtimeSessionId',
      'worktreeId',
      'offset',
      'length',
      'includeHidden',
      'limit',
      'cursor',
    ],
    'dev.sandbox.status': ['runtimeSessionId'],
    'dev.sandbox.restart': ['runtimeSessionId'],
    'dev.sandbox.saveFile': [
      'path',
      'runtimeSessionId',
      'worktreeId',
      'eolPolicy',
      'contentBase64',
    ],
    'dev.sandbox.gitIndex': ['action', 'runtimeSessionId', 'worktreeId', 'paths', 'message'],
    'dev.resources.processes': ['runtimeSessionId', 'worktreeId', 'limit', 'cursor'],
    'dev.resources.metrics': ['runtimeSessionId', 'worktreeId', 'from', 'to', 'limit', 'cursor'],
    'dev.resources.ports': ['runtimeSessionId', 'worktreeId', 'limit', 'cursor'],
    'dev.terminal.create': [
      'runtimeSessionId',
      'worktreeId',
      'shellProfileId',
      'promptMode',
      'cols',
      'rows',
    ],
    'dev.terminal.resize': ['terminalId', 'cols', 'rows'],
    'dev.terminal.signal': ['signal', 'terminalId', 'confirmationId'],
    'dev.terminal.terminate': ['terminalId', 'confirmationId'],
    'dev.harness.inventoryRefresh': ['probe'],
    'dev.harness.install': ['harnessId'],
    'dev.harness.updateCheck': [],
    'dev.harness.update': ['harnessId'],
    'dev.prerequisites.install': ['prerequisiteId', 'approved'],
    'dev.prerequisites.cancel': ['prerequisiteId'],
    'dev.prerequisites.defer': ['prerequisiteId', 'deferred'],
  })
)

/**
 * Fields of those operations that change nothing the person decides on: the machine compares them
 * with what it holds and refuses a stale call (a steer's `target` names the run it must still
 * find), or they number the call or size its answer. Neither shown nor reported as missing.
 */
const CHECK_FIELDS: ReadonlySet<string> = new Set([
  'generation',
  'expectedGeneration',
  'expectedVersion',
  'expectedRunVersion',
  'expectedIdentity',
  'expectedIndexSha',
  'expectedHeadSha',
  'expectedHeadRef',
  'target',
  'commandId',
  'sequence',
  'statusLimit',
])

/** The long text of a change: it comes last, so a cut prompt still shows every shorter field. */
const CONTENT_FIELDS: ReadonlySet<string> = new Set([
  'text',
  'data',
  'content',
  'contentBase64',
  'message',
  'initialPrompt',
])
/** Content the machine reads as base64: the prompt shows the text it stands for. */
const BASE64_FIELDS: ReadonlySet<string> = new Set(['data', 'content', 'contentBase64'])

/** The most fields a prompt names as not shown; it counts the others. */
const HIDDEN_NAMES_MAX = 8
const HIDDEN_NAME_LENGTH_MAX = 64

/** A value on one line. Characters that reorder or break the words around them are escaped. */
export function quoted(value: unknown): string {
  return (JSON.stringify(value) ?? 'null').replace(
    /[\u007f-\u009f\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`
  )
}

/** A `WorkspacePath` object's keys; its `rootIdentity` only lets the machine refuse a stale call. */
const WORKSPACE_PATH_KEYS = 'relativePath,rootIdentity,worktreeId'

/** A file as the prompt names it: its path alone when the rest repeats what the prompt shows. */
function pathShown(value: unknown, worktreeId: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => pathShown(entry, worktreeId))
  if (typeof value !== 'object' || value === null) return value
  const path = value as Readonly<Record<string, unknown>>
  return Object.keys(path).toSorted().join(',') === WORKSPACE_PATH_KEYS &&
    path.worktreeId === worktreeId
    ? path.relativePath
    : value
}

/** The text base64 stands for, or undefined when it is not exactly that. */
function base64Text(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const bytes = Buffer.from(value, 'base64')
  if (bytes.toString('base64') !== value) return undefined
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return undefined
  }
}

/** What a prompt says about the fields it does not show: their names and sizes. */
function hiddenNote(known: boolean, hidden: readonly (readonly [string, unknown])[]): string {
  const names = hidden.slice(0, HIDDEN_NAMES_MAX).map(([name, value]) => {
    const size = (typeof value === 'string' ? value : quoted(value)).length
    const short =
      name.length > HIDDEN_NAME_LENGTH_MAX ? `${name.slice(0, HIDDEN_NAME_LENGTH_MAX)}…` : name
    return `${quoted(short)} (${size} characters)`
  })
  if (hidden.length > names.length) names.push(`${hidden.length - names.length} more`)
  const parts = [
    ...(known ? [] : ['Adea cannot describe this operation']),
    ...(names.length > 0 ? [`Not shown: ${names.join(', ')}`] : []),
  ]
  return parts.length > 0 ? ` [${parts.join('. ')}]` : ''
}

/** The start of a text that fits `max` UTF-16 units and `max` bytes of JSON; all of it when it fits. */
function cut(text: string, max: number): string {
  let units = 0
  let bytes = 0
  for (const character of text) {
    bytes += Buffer.byteLength(JSON.stringify(character)) - 2
    if (units + character.length > max || bytes > max) return text.slice(0, units)
    units += character.length
  }
  return text
}

/** A prompt as an event may carry it: one that is longer says at its end how much is missing. */
export function boundedPrompt(whole: string): { readonly prompt: string; readonly cut: boolean } {
  if (cut(whole, PROMPT_MAX) === whole) return { prompt: whole, cut: false }
  const kept = cut(whole, PROMPT_MAX - PROMPT_CUT_NOTE_MAX)
  const missing = whole.length - kept.length
  return { prompt: `${kept}… [Cut: ${missing} more characters are not shown]`, cut: true }
}

/**
 * The approval card's prompt for one Dev operation: what Octy wants to do, on which machine, and
 * every body field that says what happens there (the text typed, the file saved and its content).
 * What it leaves out it names, ahead of the rest so that a cut never drops it: a field it does not
 * know, content that is not text, or an operation it does not know. A prompt longer than the event
 * carries says at its end how much is missing. `complete` is false for all of these: the approval
 * may admit that one call, never a standing rule.
 */
export function machineRunPrompt(request: RoamMachineRun): {
  readonly prompt: string
  readonly complete: boolean
} {
  const fields = SHOWN_FIELDS.get(request.operation)
  const shown = new Map<string, string>()
  const hidden: (readonly [string, unknown])[] = []
  let content: string | undefined
  for (const [name, value] of Object.entries(request.body)) {
    if (!fields?.includes(name)) {
      if (!fields || !CHECK_FIELDS.has(name)) hidden.push([name, value])
      continue
    }
    if (!CONTENT_FIELDS.has(name)) {
      const plain =
        name === 'path' || name === 'paths' ? pathShown(value, request.body.worktreeId) : value
      shown.set(name, `${name} ${quoted(plain)}`)
      continue
    }
    const text = BASE64_FIELDS.has(name) ? base64Text(value) : value
    if (text === undefined || content !== undefined) hidden.push([name, value])
    else content = quoted(text)
  }
  const details = (fields ?? []).flatMap((name) => shown.get(name) ?? [])
  const whole = [
    machineRunWords(request.operation),
    ' on a machine',
    hiddenNote(fields !== undefined, hidden),
    details.length > 0 ? ` (${details.join(', ')})` : '',
    content === undefined ? '' : `: ${content}`,
  ]
    .join('')
    .toWellFormed()
  const { prompt, cut: short } = boundedPrompt(whole)
  return { prompt, complete: !short && fields !== undefined && hidden.length === 0 }
}

/** The standing rule that Always allow makes: this operation on this machine only. */
export function machineRunRule({ machineId, operation }: RoamMachineRun) {
  const words = machineRunWords(operation)
  return {
    tool: 'octy-machines',
    action: operation.toLowerCase(),
    scope: `machine:${machineId.toLowerCase()}`,
    label: `${words} on this machine`.slice(0, 160),
    short: `${words.charAt(0).toLowerCase()}${words.slice(1)} here`.slice(0, 80),
  }
}
