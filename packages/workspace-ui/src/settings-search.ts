// Search over Settings. One table names every setting a person can look for, the section it lives
// in and the words they might use for it; the command palette ranks it and a pick opens the
// section and flashes the row (see `settings-highlight.ts`). A test reads the panels' sources and
// fails when an entry names a label no panel renders, so a renamed row cannot leave a dead link.
import { registeredApps, settingsPageContributions } from '@adea-ai/app-sdk/registry'
import { defaultShortcuts, shortcutRows } from '@adea-ai/dev-view/shortcuts'
import { settingsDeviceWorkspace, settingsSections, type SettingsSection } from './settings-section'

/** A section id the table names: Adea's own, or the framework's Appearance. */
type SettingsSearchSection = SettingsSection | 'appearance'

export type SettingsSearchEntry = Readonly<{
  /** Stable id, `<section>.<kebab-label>`. */
  id: string
  /** The page's `#settings/<id>`: one the table names, or an app's own. */
  section: string
  /** The text the panel renders for the row or section heading; the flash looks for it. */
  label: string
  /** What the result shows when the rendered label alone is ambiguous ("Name"). */
  title: string
  /** Other words for it, so "dark mode" finds Appearance. */
  keywords: readonly string[]
  /** False when the panel is not Adea's to match (framework or lazy pane): open it, no flash. */
  flash: boolean
  /** Only on the page of a workspace that lives on this device, or only on that of an account's. */
  on?: 'device' | 'account'
}>

const kebab = (text: string) =>
  text
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '-')
    .replaceAll(/^-|-$/g, '')

type Row = readonly [
  label: string,
  keywords?: readonly string[],
  options?: Readonly<{ title?: string; flash?: boolean; on?: 'device' | 'account' }>,
]

const table: Readonly<Partial<Record<SettingsSearchSection, readonly Row[]>>> = {
  account: [
    ['Account', ['sign in', 'sign out', 'log in', 'log out', 'login', 'guest']],
    ['Open at login', ['startup', 'launch', 'autostart', 'boot', 'start with computer']],
    ['Capture a window', ['screenshot', 'snapshot', 'shortcut', 'screen recording', 'hotkey']],
    [
      'Default editor',
      ['ide', 'vscode', 'visual studio code', 'cursor', 'zed', 'antigravity', 'open in editor'],
    ],
    [
      'Default terminal app',
      ['terminal', 'iterm', 'ghostty', 'warp', 'shell', 'console', 'open in terminal'],
    ],
    ['App icon', ['dock', 'logo', 'icon']],
    ['File openers', ['open files', 'extension', 'external app', 'open with', 'file type']],
    ['Add a file type', ['extension', 'open with', 'file opener']],
    ['Photo', ['avatar', 'picture'], { title: 'Profile photo', on: 'account' }],
    ['Name', ['username', 'display name', 'profile'], { on: 'account' }],
    ['Delete this account', ['delete account', 'close account'], { on: 'account' }],
  ],
  appearance: [
    [
      'Appearance',
      ['theme', 'dark mode', 'light mode', 'dark', 'light', 'accent', 'font', 'colors', 'zoom'],
      { flash: false },
    ],
    [
      'Tabs',
      ['session tabs', 'horizontal', 'vertical', 'sessions', 'dev tabs', 'sidebar'],
      { flash: false },
    ],
    [
      'Agent view',
      ['agent tui', 'chat ui', 'cli', 'chat', 'terminal', 'session ui', 'open sessions as'],
      { flash: false },
    ],
  ],
  workspaces: [
    ['Workspaces', ['switch workspace', 'create workspace', 'new workspace', 'your workspaces']],
  ],
  'workspace-general': [
    ['Name', ['workspace name', 'rename'], { title: 'Workspace name' }],
    ['Icon', ['workspace icon', 'emoji'], { title: 'Workspace icon' }],
    ['Accent', ['workspace accent', 'color', 'colour'], { title: 'Workspace accent' }],
    ['Virtual world', ['3d', 'virtual view']],
    ['Export workspace', ['backup', 'download', 'portable'], { on: 'account' }],
    ['Restore from export', ['import', 'backup', 'restore'], { on: 'account' }],
    [
      'Allow guest links',
      ['guest', 'share', 'outside', 'external', 'sharing', 'turn off links'],
      { on: 'account' },
    ],
    [
      'Guest link activity',
      ['guest', 'audit', 'log', 'history', 'opened', 'revoked'],
      { on: 'account' },
    ],
    ['Backup passphrase', ['home backup', 'password'], { on: 'device' }],
    ['Export Home', ['home backup', 'download'], { on: 'device' }],
    ['Backup file', ['home backup', 'restore'], { on: 'device' }],
    ['Restore Home', ['home backup', 'import'], { on: 'device' }],
    ['Archive workspace', ['hide', 'retire'], { on: 'account' }],
    ['Archived workspaces', ['unarchive', 'restore workspace']],
    ['Archived projects', ['unarchive', 'restore project'], { on: 'account' }],
    ['Delete workspace', ['remove workspace', 'erase'], { on: 'account' }],
  ],
  'workspace-memory': [
    ['Use memory in new agent sessions', ['remember', 'notes', 'context']],
    ['Add a note', ['new note', 'memory note']],
  ],
  machines: [
    [
      'Your machines',
      [
        'ssh',
        'ssh config',
        'remote',
        'server',
        'host',
        'add machine',
        'known hosts',
        'adea pair',
        'pairing code',
        'direct',
        'this computer',
        'paired',
        'execution hosts',
        'runtimes',
        'devices',
        'computers',
        'this computer',
        'pair',
        'who can control',
        'control grants',
        'revoke',
      ],
    ],
    ['Pi Roam', ['roam', 'agent runtime', 'download', 'reinstall'], { on: 'device' }],
    ['Client-only mode', ['remote only', 'turn off local', 'this computer']],
    ['Native session inventory', ['session metadata', 'capture']],
    ['Who can control this computer?', ['access', 'remote control', 'approval']],
    ['This app', ['approve', 'remote access', 'browser'], { on: 'account' }],
    ['Relay approval', ['relay', 'approve', 'browser'], { on: 'account' }],
    ["This browser's code", ['approval code', 'relay'], { on: 'account' }],
    ['Phones and other machines', ['adea connect', 'sign in', 'pair a phone'], { on: 'device' }],
  ],
  'machine-execution': [
    [
      'Execution mode',
      [
        'default execution mode',
        'local',
        'worktree',
        'sandbox',
        'isolation',
        'worktrees',
        'execution',
        'new session mode',
      ],
    ],
    ['Readiness', ['prerequisites', 'install', 'setup', 'gitbutler', 'requirements']],
    ['Projects', ['project override', 'project mode', 'per project']],
    ['Worktree location', ['worktree folder', 'worktree path', 'directory', '.adea/worktrees']],
    ['Default shell', ['shell', 'zsh', 'bash', 'fish', 'powershell', 'login shell']],
    ['Sandbox code', ['clone', 'mount', 'isolation']],
    ['Sandbox agents', ['sandbox harnesses', 'isolation']],
    ['GitButler', ['branch manager', 'install gitbutler'], { title: 'Install GitButler' }],
  ],
  'machine-agents': [
    [
      'Harnesses',
      [
        'installed agents',
        'claude code',
        'codex',
        'antigravity',
        'agy',
        'gemini',
        'cli agents',
        'harness order',
        'default',
      ],
      { title: 'Harnesses on this computer' },
    ],
    ['Skip permission prompts', ['launch defaults', 'yolo', 'bypass', 'approvals']],
    ['Full screen', ['launch defaults', 'alternate screen']],
    ['Claude Code flags', ['launch defaults', 'arguments', 'options']],
  ],
  'machine-providers': [
    [
      'Octy Providers',
      [
        'add provider',
        'api key',
        'sign in',
        'claude',
        'chatgpt',
        'openai',
        'anthropic',
        'antigravity',
        'gemini',
        'openrouter',
        'provider keys',
      ],
    ],
    [
      'Usage limits',
      [
        'quota',
        'rate limit',
        'remaining',
        'subscription',
        'sign in',
        'claude code',
        'codex',
        'grok build',
      ],
    ],
    [
      'Accounts',
      ['add account', 'second account', 'switch account'],
      { title: 'Provider accounts' },
    ],
    ['Continue when the limit resets', ['after a usage limit', 'resume', 'quota']],
  ],
  'machine-octy': [
    [
      'Runs on',
      ['octy machine', 'host machine', 'always on', 'which machine', 'durable agents'],
      { on: 'account' },
    ],
    ['Machines', ['octy access', 'grant', 'permissions', 'who can control', 'ssh', 'view', 'full']],
    ['Default payer', ['who pays', 'billing']],
    ['Spend cap', ['budget', 'limit', 'maximum', 'cost']],
    ['Agent models', ['lead model', 'default model', 'model', 'llm', 'threads model']],
    ['Who pays', ['payer', 'billing', 'credits', 'subscription', 'api key', 'funding']],
    ['Pi host', ['pi durable', 'turn off octy', 'disable', 'stop', 'background', 'agent host']],
  ],
  'machine-connections': [
    ['Messaging', ['telegram', 'slack', 'discord', 'chat', 'bot', 'botfather', 'messaging']],
    ['Command-line tools', ['gh', 'glab', 'wrangler', 'cli', 'tools']],
    ['Figma', ['design tools', 'mcp']],
    ['Canva', ['design tools', 'mcp']],
    ['Other servers', ['mcp servers', 'design tools', 'tools']],
  ],
  'machine-permissions': [
    [
      'Permissions',
      ['accessibility', 'screen recording', 'microphone', 'camera', 'full disk access', 'macos'],
      { flash: false },
    ],
    ['Accessibility', ['system control', 'macos']],
    ['Screen Recording', ['system control', 'macos', 'screenshot']],
    ['Automation (Apple Events)', ['system interactions', 'macos', 'applescript']],
    ['Notifications', ['system interactions'], { title: 'Notification permission' }],
    ['Microphone', ['system interactions', 'dictation'], { title: 'Microphone permission' }],
    ['Capabilities', ['tools', 'device capabilities', 'local capabilities']],
    ['Sandboxes', ['isolation', 'sandbox', 'capabilities']],
    ['Approved folders', ['roots', 'allowed folders', 'access', 'permissions']],
    ['Who can use it', ['ssh access', 'grant', 'controllers', 'who can control', 'revoke']],
  ],
  'workspace-machines': [
    ['Machines in this workspace', ['enable machine', 'disable machine', 'hide machine', 'ssh']],
  ],
  'workspace-overrides': [
    [
      'Provider keys',
      ['api key', 'overrides', 'workspace key', 'own key', 'openai', 'anthropic', 'provider'],
    ],
    [
      'Git hosting',
      ['github', 'gitlab', 'pull request', 'repository', 'git', 'account', 'overrides'],
    ],
  ],
  agents: [
    [
      'Name conversations from',
      ['thread name', 'title', 'rename', 'conversation title', 'chat name'],
    ],
    ['Show message times', ['timestamp', 'time', 'clock', 'sent at', 'conversation', 'chat']],
    [
      'Agent view detail',
      ['output detail', 'verbosity', 'tool calls', 'minimal', 'detailed', 'agent view', 'work'],
    ],
    [
      'Dev chat detail',
      ['output detail', 'verbosity', 'tool calls', 'minimal', 'detailed', 'chat', 'work'],
    ],
    [
      'Remember harness and model',
      ['last model', 'default model', 'composer model', 'customize', 'remember'],
    ],
    ['Sleep idle agents', ['idle', 'suspend', 'memory', 'pause']],
    ['Harnesses and accounts', ['claude code', 'codex', 'gemini', 'default harness']],
    ['Your agents', ['agent list', 'roster']],
  ],
  'source-control': [
    [
      'Branch manager',
      ['gitbutler', 'branches', 'git', 'but', 'source control', 'vcs'],
      { title: 'GitButler' },
    ],
    ['Execution mode', ['worktrees', 'worktree', 'git worktree', 'checkout', 'local', 'branches']],
    ['New worktree', ['create worktree', 'add worktree', 'shortcut']],
    [
      'Copy into new worktrees',
      ['.env', 'env', 'dotenv', 'environment variables', 'worktreeinclude', 'secrets'],
    ],
  ],
  'input-notifications': [
    ['Composer', ['message box', 'chat input']],
    ['Send messages with', ['enter', 'ctrl enter', 'cmd enter', 'newline', 'send key', 'return']],
    ['Panes', ['pane', 'split', 'terminal', 'focus']],
    [
      'Focus panes on',
      ['focus follows mouse', 'hover', 'click to focus', 'mouse', 'active pane', 'terminal focus'],
    ],
    ['Files', ['editor', 'code editor', 'files', 'tree', 'explorer']],
    [
      'Show hidden and ignored files',
      ['dotfiles', 'hidden', 'gitignore', 'ignored', 'node_modules', 'tree', 'explorer'],
    ],
    ['Autosave', ['auto save', 'save automatically', 'editor', 'files']],
    ['Notifications', ['notify', 'alerts']],
    ['Permission', ['notify', 'system settings'], { title: 'Allow notifications' }],
    [
      'Approval needed',
      ['notify', 'alert', 'permission request'],
      { title: 'Notify: approval needed' },
    ],
    ['Input needed', ['notify', 'alert', 'question'], { title: 'Notify: input needed' }],
    ['Turn finished', ['notify', 'alert', 'done', 'complete'], { title: 'Notify: turn finished' }],
    ['Errors', ['notify', 'alert', 'failure'], { title: 'Notify: errors' }],
    ['Play a sound', ['notification sound', 'chime', 'mute', 'silent', 'audio']],
    ['Completion sound', ['notification sound', 'finished', 'chime', 'audio']],
    ['Workspace soundtrack', ['music', 'ambient', 'sound']],
  ],
  // The framework's Voice panel.
  voice: [
    [
      'Dictation',
      [
        'microphone',
        'voice',
        'speech',
        'dictate',
        'speech to text',
        'composer dictation',
        'engine',
      ],
    ],
    ['Send after dictating', ['auto send', 'voice send', 'dictation submit', 'speak to send']],
    [
      'Language',
      ['dictation language', 'voice language', 'speech language', 'locale'],
      { title: 'Dictation language' },
    ],
    ['Read aloud', ['text to speech', 'tts', 'speak', 'voice', 'narrate', 'engine']],
    ['Voice', ['read aloud voice', 'speaker'], { title: 'Read aloud voice' }],
    ['Speaking rate', ['speech speed', 'voice speed', 'rate']],
    ['Test voice', ['read aloud', 'preview']],
    ['Your models', ['speech models', 'voice models', 'whisper']],
    ['Offline only', ['on device', 'network', 'private speech']],
    ['Allow downloads', ['speech models', 'voice models']],
    ['Microphone', ['microphone access', 'check microphone', 'permission']],
  ],
  prompts: [
    [
      'Templates',
      ['prompt templates', 'saved prompts', 'suggestions', 'snippets', 'quick prompts'],
      { title: 'Prompt templates' },
    ],
  ],
  'top-bar': [
    [
      'Action buttons',
      [
        'top bar',
        'toolbar',
        'app bar',
        'header',
        'runtime resources',
        'appearance button',
        'bell',
        'reorder',
        'customize',
      ],
    ],
    ['Back and forward', ['navigation', 'history', 'arrows', 'top bar', 'toolbar']],
  ],
  // Terminal and Code open the Appearance panel on their tab: nothing to flash in the dialog.
  terminal: [
    ['Terminal theme', ['terminal colors', 'terminal palette', 'ansi'], { flash: false }],
    [
      'Terminal font',
      ['font family', 'font size', 'monospace', 'nerd font', 'text size'],
      { flash: false },
    ],
    [
      'Default shell',
      ['login shell', 'zsh', 'bash', 'fish', 'nushell', 'pwsh', 'shell'],
      { flash: false },
    ],
    [
      'Terminal view',
      ['adea view', 'blocks', 'ps1', 'prompt', 'shell view', 'input editor'],
      { flash: false },
    ],
    ['Line height', ['spacing', 'line spacing'], { flash: false }],
    ['Cursor', ['cursor style', 'caret', 'blink', 'bar', 'block', 'underline'], { flash: false }],
    ['Block style', ['blocks', 'dividers', 'density', 'compact'], { flash: false }],
    [
      'Toolbar',
      [
        'bottom toolbar',
        'top',
        'agent toolbar',
        'chips',
        'cli agent',
        'claude code',
        'codex',
        'pi',
        'voice',
        'attach',
        'node',
      ],
      { flash: false },
    ],
  ],
  code: [
    ['Code theme', ['syntax colors', 'editor theme', 'diff colors'], { flash: false }],
    ['Code font', ['editor font', 'font family', 'font size', 'monospace'], { flash: false }],
    ['Word wrap', ['wrap lines', 'long lines', 'line wrapping', 'soft wrap'], { flash: false }],
    ['Line numbers', ['gutter', 'line number'], { flash: false }],
    ['Highlight current line', ['active line', 'caret line'], { flash: false }],
  ],
  'privacy-data': [
    ['On this computer', ['private', 'local']],
    ['Local/private content', ['encryption', 'private messages', 'local content']],
  ],
  'device-sync': [
    ['Cloud sync', ['sync', 'cloud', 'backup', 'encrypted']],
    ['Octy chats', ['cloud sync', 'conversations', 'session history', 'threads']],
    ['Coding agents', ['cloud sync', 'session history', 'claude code', 'codex']],
    ['Artifacts', ['cloud sync', 'documents', 'images', 'outputs']],
    ['Storage', ['space', 'disk', 'used'], { on: 'account' }],
    ['Sync a folder', ['folder sync', 'add folder']],
    ['Folders', ['folder sync', 'git', 'files', 'machines', 'project', 'branch']],
  ],
  'archived-sessions': [
    [
      'Archived sessions',
      ['archive', 'unarchive', 'restore', 'delete sessions', 'storage', 'clear'],
      { flash: false },
    ],
  ],
}

const staticEntries: readonly SettingsSearchEntry[] = Object.entries(table).flatMap(
  ([section, rows]) =>
    (rows ?? []).map(([label, keywords = [], options]) => ({
      id: `${section}.${kebab(label)}`,
      section: section as SettingsSearchSection,
      label,
      title: options?.title ?? label,
      keywords,
      flash: options?.flash ?? true,
      on: options?.on,
    }))
)

// Every chord the Keyboard shortcuts page lists is a setting too ("Toggle focus mode").
const shortcutEntries: readonly SettingsSearchEntry[] = shortcutRows(
  defaultShortcuts('linux'),
  'Ctrl'
).map((row): SettingsSearchEntry => ({
  id: `keyboard.${kebab(row.label)}`,
  section: 'keyboard',
  label: row.label,
  title: row.label,
  keywords: ['shortcut', 'keybinding', 'hotkey', 'chord', 'keys', 'rebind'],
  flash: true,
}))

/** Every setting of Adea's own, in table order. */
export const settingsSearchEntries: readonly SettingsSearchEntry[] = [
  ...staticEntries,
  ...shortcutEntries,
]

/** Counters for hermetic audit tests and benchmarks; disabled (undefined) on the normal path. */
export type SettingsSearchAudit = Readonly<{
  indexBuilds: number
  preparedEntries: number
  entryScans: number
  queryFolds: number
  fieldFolds: number
  sectionFolds: number
  wordSplits: number
  tieBreaks: number
  scoreObjects: number
  queryAllocations: number
  cacheHits: number
}>

type AuditCounters = { -readonly [Key in keyof SettingsSearchAudit]: number }

let activeAudit: AuditCounters | undefined

const zeroAudit = (): AuditCounters => ({
  indexBuilds: 0,
  preparedEntries: 0,
  entryScans: 0,
  queryFolds: 0,
  fieldFolds: 0,
  sectionFolds: 0,
  wordSplits: 0,
  tieBreaks: 0,
  scoreObjects: 0,
  queryAllocations: 0,
  cacheHits: 0,
})

export function startSettingsSearchAudit(): void {
  activeAudit = zeroAudit()
}

export function stopSettingsSearchAudit(): SettingsSearchAudit {
  const audit = activeAudit ?? zeroAudit()
  activeAudit = undefined
  return { ...audit }
}

const foldQuery = (text: string): string => {
  if (activeAudit !== undefined) activeAudit.queryFolds += 1
  return text.toLowerCase()
}

const foldField = (text: string): string => {
  if (activeAudit !== undefined) activeAudit.fieldFolds += 1
  return text.toLowerCase()
}

const foldSection = (text: string): string => {
  if (activeAudit !== undefined) activeAudit.sectionFolds += 1
  return text.toLowerCase()
}

type AppsSnapshot = ReturnType<typeof registeredApps>
type PagesSnapshot = ReturnType<typeof settingsPageContributions>
type SectionInfo = Readonly<{
  pages: PagesSnapshot
  labels: ReadonlyMap<string, string>
  lower: Map<string, string>
}>

// Registry contributions only change when `registeredApps()` publishes a fresh frozen array, so
// pages, section labels and folded section names are derived once per registry snapshot.
const sectionInfos = new WeakMap<AppsSnapshot, SectionInfo>()

function sectionInfoFor(apps: AppsSnapshot): SectionInfo {
  const cached = sectionInfos.get(apps)
  if (cached !== undefined) return cached
  const pages = settingsPageContributions(apps)
  const labels = new Map<string, string>()
  for (const page of pages) if (!labels.has(page.key)) labels.set(page.key, page.label)
  const info: SectionInfo = { pages, labels, lower: new Map() }
  sectionInfos.set(apps, info)
  return info
}

const sectionNameFor = (info: SectionInfo, section: string): string =>
  section === 'appearance' ? 'Appearance' : (info.labels.get(section) ?? section)

const sectionLowerFor = (info: SectionInfo, section: string): string => {
  const cached = info.lower.get(section)
  if (cached !== undefined) return cached
  const lower = foldSection(sectionNameFor(info, section))
  info.lower.set(section, lower)
  return lower
}

/** A section's name as Settings lists it: its page's label (the framework's own Appearance). */
export const settingsSectionName = (section: string): string =>
  section === 'appearance'
    ? 'Appearance'
    : (sectionInfoFor(registeredApps()).labels.get(section) ?? section)

type PreparedText = Readonly<{
  lower: string
  words: readonly string[]
}>

type PreparedContent = Readonly<{
  label: PreparedText
  title: PreparedText
  keywords: readonly PreparedText[]
}>

const WORD_SEPARATOR = /[^a-z0-9]+/
const NO_KEYWORDS: readonly PreparedText[] = []
const preparedContents = new WeakMap<SettingsSearchEntry, PreparedContent>()

const prepareText = (
  text: string,
  strings: Map<string, PreparedText> | undefined
): PreparedText => {
  const cached = strings?.get(text)
  if (cached !== undefined) return cached
  const lower = foldField(text)
  if (activeAudit !== undefined) activeAudit.wordSplits += 1
  const prepared: PreparedText = { lower, words: lower.split(WORD_SEPARATOR).filter(Boolean) }
  strings?.set(text, prepared)
  return prepared
}

const prepareContent = (
  entry: SettingsSearchEntry,
  strings?: Map<string, PreparedText>
): PreparedContent => {
  const cached = preparedContents.get(entry)
  if (cached !== undefined) return cached
  const label = prepareText(entry.label, strings)
  const title = entry.title === entry.label ? label : prepareText(entry.title, strings)
  const keywords =
    entry.keywords.length === 0
      ? NO_KEYWORDS
      : entry.keywords.map((keyword) => prepareText(keyword, strings))
  const content: PreparedContent = { label, title, keywords }
  preparedContents.set(entry, content)
  if (activeAudit !== undefined) activeAudit.preparedEntries += 1
  return content
}

type IndexedEntry = Readonly<{
  entry: SettingsSearchEntry
  content: PreparedContent
  sectionLower: string
}>

type SettingsSearchIndex = Readonly<{
  apps: AppsSnapshot
  device: boolean | undefined
  entries: readonly IndexedEntry[]
  byResultId: ReadonlyMap<string, SettingsSearchEntry>
  queries: Map<string, readonly SettingsSearchEntry[]>
}>

const knownSettingsSections = new Set<string>(settingsSections)
let cachedIndex: SettingsSearchIndex | undefined

/** The pages other apps add: each page, and the fields of one drawn from an app's settings. */
function buildIndex(apps: AppsSnapshot, device: boolean | undefined): SettingsSearchIndex {
  if (activeAudit !== undefined) activeAudit.indexBuilds += 1
  const info = sectionInfoFor(apps)
  const strings = new Map<string, PreparedText>()
  const entries: IndexedEntry[] = []
  const byResultId = new Map<string, SettingsSearchEntry>()
  const add = (entry: SettingsSearchEntry) => {
    const indexed: IndexedEntry = {
      entry,
      content: prepareContent(entry, strings),
      sectionLower: sectionLowerFor(info, entry.section),
    }
    entries.push(indexed)
    const resultId = `setting:${entry.id}`
    if (!byResultId.has(resultId)) byResultId.set(resultId, entry)
  }
  for (const entry of settingsSearchEntries) {
    if (entry.on === undefined || device === undefined || (entry.on === 'device') === device)
      add(entry)
  }
  for (const page of info.pages) {
    if (knownSettingsSections.has(page.key)) continue
    const flash = page.fields !== undefined
    const keywords = [page.app.name]
    add({
      id: `${page.key}.page`,
      section: page.key,
      label: page.label,
      title: page.label,
      keywords,
      flash,
    })
    for (const field of page.fields ?? []) {
      add({
        id: `${page.key}.field-${field.key}`,
        section: page.key,
        label: field.label,
        title: field.label,
        keywords,
        flash,
      })
    }
  }
  return { apps, device, entries, byResultId, queries: new Map() }
}

/** Everything there is to find now: kept until the open workspace or installed apps change. */
function currentIndex(): SettingsSearchIndex {
  const device = settingsDeviceWorkspace()
  const apps = registeredApps()
  if (cachedIndex !== undefined && cachedIndex.apps === apps && cachedIndex.device === device)
    return cachedIndex
  cachedIndex = buildIndex(apps, device)
  return cachedIndex
}

/** How well `text` answers `needle`, 0 for no match: exact, prefix, word prefix, substring. */
function textScore(needle: string, text: PreparedText): number {
  const haystack = text.lower
  if (haystack === needle) return 100
  if (haystack.startsWith(needle)) return 90
  if (text.words.some((word) => word.startsWith(needle))) return 80
  if (haystack.includes(needle)) return 70
  return 0
}

/** Letters of `needle` appear in order in `text`; typo tolerance for a label only. */
function inOrder(needle: string, lower: string): boolean {
  let cursor = 0
  for (const character of lower) {
    if (character !== needle[cursor]) continue
    cursor += 1
    if (cursor === needle.length) return true
  }
  return cursor === needle.length
}

/** Score a prepared entry except for its section check, which only a text miss needs. */
const SECTION_CHECK = -1
function scoreContent(needle: string, content: PreparedContent): number {
  let label = textScore(needle, content.label)
  if (label < 100) {
    const title = textScore(needle, content.title)
    if (title > label) label = title
  }
  if (label === 100) return 100
  let keyword = 0
  for (const candidate of content.keywords) {
    const score = textScore(needle, candidate)
    if (score > keyword) {
      keyword = score
      if (keyword === 100) break
    }
  }
  // A synonym ranks with a label but a label that is the term wins a tie.
  const best = Math.max(label, keyword > 0 ? keyword - 1 : 0)
  if (best > 0) return best
  if (needle.length >= 3 && inOrder(needle, content.label.lower)) return 40
  return SECTION_CHECK
}

const scoreIndexed = (needle: string, indexed: IndexedEntry): number => {
  const score = scoreContent(needle, indexed.content)
  return score === SECTION_CHECK ? (indexed.sectionLower.includes(needle) ? 20 : 0) : score
}

/**
 * The score of one entry for a query, or 0. A label hit ranks highest; a curated keyword ranks
 * just under it; the section name only counts when it literally contains the query, so a long
 * name cannot match by scattering letters.
 */
export function scoreSetting(query: string, entry: SettingsSearchEntry): number {
  const needle = foldQuery(query.trim())
  if (needle.length === 0) return 0
  const score = scoreContent(needle, prepareContent(entry))
  if (score !== SECTION_CHECK) return score
  const info = sectionInfoFor(registeredApps())
  return sectionLowerFor(info, entry.section).includes(needle) ? 20 : 0
}

/** The lowest score a label, title or keyword earns by containing the query (a synonym's 70 − 1). */
const TEXT_MATCH = 69

/** 0 for a label, title or keyword match, 1 for a section name match, 2 for letters in order. */
const tier = (score: number) => (score >= TEXT_MATCH ? 0 : score === 20 ? 1 : 2)

const QUERY_CACHE_LIMIT = 64
const TOP_K_LIMIT = 64

const isBoundedLimit = (limit: number): boolean =>
  Number.isInteger(limit) && limit > 0 && limit <= TOP_K_LIMIT

const compareScored = (
  leftScore: number,
  left: SettingsSearchEntry,
  rightScore: number,
  right: SettingsSearchEntry
): number => {
  const byScore = rightScore - leftScore
  if (byScore !== 0) return byScore
  if (left.title === right.title) return 0
  if (activeAudit !== undefined) activeAudit.tieBreaks += 1
  return left.title.localeCompare(right.title)
}

/** Keeps the best `capacity` candidates in rank order without sorting or storing the rest. */
function insertRanked(
  entries: SettingsSearchEntry[],
  scores: number[],
  entry: SettingsSearchEntry,
  score: number,
  capacity: number
): void {
  const count = entries.length
  if (
    count === capacity &&
    compareScored(score, entry, scores[count - 1]!, entries[count - 1]!) >= 0
  )
    return
  let low = 0
  let high = count
  while (low < high) {
    const mid = (low + high) >>> 1
    if (compareScored(score, entry, scores[mid]!, entries[mid]!) < 0) high = mid
    else low = mid + 1
  }
  if (low >= capacity) return
  if (count < capacity) {
    entries.push(entry)
    scores.push(score)
    for (let i = count; i > low; i--) {
      entries[i] = entries[i - 1]!
      scores[i] = scores[i - 1]!
    }
  } else {
    for (let i = count - 1; i > low; i--) {
      entries[i] = entries[i - 1]!
      scores[i] = scores[i - 1]!
    }
  }
  entries[low] = entry
  scores[low] = score
}

const cacheResult = (
  index: SettingsSearchIndex,
  key: string,
  result: readonly SettingsSearchEntry[]
): readonly SettingsSearchEntry[] => {
  if (index.queries.size >= QUERY_CACHE_LIMIT) {
    const oldest = index.queries.keys().next().value
    if (oldest !== undefined) index.queries.delete(oldest)
  }
  index.queries.set(key, result)
  return result
}

/** The best matches for a query, best first. Entries tie-break on their title. */
export function searchSettings(query: string, limit = 6): readonly SettingsSearchEntry[] {
  const needle = foldQuery(query.trim())
  const index = currentIndex()
  if (needle.length === 0 || limit === 0) return []
  const cacheKey = `all\0${String(limit)}\0${needle}`
  const cached = index.queries.get(cacheKey)
  if (cached !== undefined) {
    if (activeAudit !== undefined) activeAudit.cacheHits += 1
    return cached
  }
  if (activeAudit !== undefined) activeAudit.entryScans += index.entries.length
  let result: readonly SettingsSearchEntry[]
  if (isBoundedLimit(limit)) {
    const entries: SettingsSearchEntry[] = []
    const scores: number[] = []
    if (activeAudit !== undefined) activeAudit.queryAllocations += 2
    for (const item of index.entries) {
      const score = scoreIndexed(needle, item)
      if (score > 0) insertRanked(entries, scores, item.entry, score, limit)
    }
    result = entries
  } else {
    const matches: { entry: SettingsSearchEntry; score: number }[] = []
    if (activeAudit !== undefined) activeAudit.queryAllocations += 1
    for (const item of index.entries) {
      const score = scoreIndexed(needle, item)
      if (score <= 0) continue
      matches.push({ entry: item.entry, score })
      if (activeAudit !== undefined) {
        activeAudit.scoreObjects += 1
        activeAudit.queryAllocations += 1
      }
    }
    const sorted = matches.toSorted((left, right) =>
      compareScored(left.score, left.entry, right.score, right.entry)
    )
    result = sorted.slice(0, limit).map(({ entry }) => entry)
    if (activeAudit !== undefined) activeAudit.queryAllocations += 3
  }
  return cacheResult(index, cacheKey, result)
}

/**
 * The Settings sidebar's results: only the closest kind of match there is. Entries whose label,
 * title or a keyword contains the query (or a word starting with it) win; failing those, entries
 * of a section whose name contains it; failing those, labels with the query's letters in order.
 */
export function searchSettingsStrict(query: string, limit = 12): readonly SettingsSearchEntry[] {
  const needle = foldQuery(query.trim())
  const index = currentIndex()
  if (needle.length === 0 || limit === 0) return []
  const cacheKey = `strict\0${String(limit)}\0${needle}`
  const cached = index.queries.get(cacheKey)
  if (cached !== undefined) {
    if (activeAudit !== undefined) activeAudit.cacheHits += 1
    return cached
  }
  if (activeAudit !== undefined) activeAudit.entryScans += index.entries.length
  let result: readonly SettingsSearchEntry[]
  if (isBoundedLimit(limit)) {
    const entries: SettingsSearchEntry[] = []
    const scores: number[] = []
    let bestTier = 3
    if (activeAudit !== undefined) activeAudit.queryAllocations += 2
    for (const item of index.entries) {
      const score = scoreIndexed(needle, item)
      if (score <= 0) continue
      const matchTier = tier(score)
      if (matchTier > bestTier) continue
      if (matchTier < bestTier) {
        bestTier = matchTier
        entries.length = 0
        scores.length = 0
      }
      insertRanked(entries, scores, item.entry, score, limit)
    }
    result = entries
  } else {
    const matches: { entry: SettingsSearchEntry; score: number }[] = []
    let bestTier = 3
    if (activeAudit !== undefined) activeAudit.queryAllocations += 1
    for (const item of index.entries) {
      const score = scoreIndexed(needle, item)
      if (score <= 0) continue
      const matchTier = tier(score)
      if (matchTier > bestTier) continue
      if (matchTier < bestTier) {
        bestTier = matchTier
        matches.length = 0
      }
      matches.push({ entry: item.entry, score })
      if (activeAudit !== undefined) {
        activeAudit.scoreObjects += 1
        activeAudit.queryAllocations += 1
      }
    }
    const sorted = matches.toSorted((left, right) =>
      compareScored(left.score, left.entry, right.score, right.entry)
    )
    result = sorted.slice(0, limit).map(({ entry }) => entry)
    if (activeAudit !== undefined) activeAudit.queryAllocations += 3
  }
  return cacheResult(index, cacheKey, result)
}

/** The palette result id for an entry, and the entry an id names. */
export const settingResultId = (entry: SettingsSearchEntry) => `setting:${entry.id}`
export const settingForResultId = (id: string): SettingsSearchEntry | undefined =>
  id.startsWith('setting:') ? currentIndex().byResultId.get(id) : undefined
