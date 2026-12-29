// Search over Settings. One table names every setting a person can look for, the section it lives
// in and the words they might use for it; the command palette ranks it and a pick opens the
// section and flashes the row (see `settings-highlight.ts`). A test reads the panels' sources and
// fails when an entry names a label no panel renders, so a renamed row cannot leave a dead link.
import { settingsPageContributions } from '@adea-ai/app-sdk/registry'
import { defaultShortcuts, shortcutRows } from '@adea-ai/dev-view/shortcuts'
import {
  settingsDeviceWorkspace,
  settingsPageLabel,
  settingsSections,
  type SettingsSection,
} from './settings-section'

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

/** A section's name as Settings lists it: its page's label (the framework's own Appearance). */
export const settingsSectionName = (section: string): string =>
  section === 'appearance' ? 'Appearance' : (settingsPageLabel(section) ?? section)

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

/** The pages other apps add: each page, and the fields of one drawn from an app's settings. */
const appEntries = (): readonly SettingsSearchEntry[] =>
  settingsPageContributions()
    .filter((page) => !(settingsSections as readonly string[]).includes(page.key))
    .flatMap((page) => {
      const entry = (id: string, label: string, keywords: readonly string[]) => ({
        id: `${page.key}.${id}`,
        section: page.key,
        label,
        title: label,
        keywords,
        flash: page.fields !== undefined,
      })
      return [
        entry('page', page.label, [page.app.name]),
        ...(page.fields ?? []).map((field) =>
          entry(`field-${field.key}`, field.label, [page.app.name])
        ),
      ]
    })

/** Everything there is to find now: no row that the open workspace's page leaves out. */
const searchable = (): readonly SettingsSearchEntry[] => {
  const onDevice = settingsDeviceWorkspace()
  const here = settingsSearchEntries.filter(
    ({ on }) => on === undefined || onDevice === undefined || (on === 'device') === onDevice
  )
  return [...here, ...appEntries()]
}

const words = (text: string) =>
  text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)

/** How well `text` answers `needle`, 0 for no match: exact, prefix, word prefix, substring. */
function textScore(needle: string, text: string): number {
  const haystack = text.toLowerCase()
  if (haystack === needle) return 100
  if (haystack.startsWith(needle)) return 90
  if (words(haystack).some((word) => word.startsWith(needle))) return 80
  if (haystack.includes(needle)) return 70
  return 0
}

/** Letters of `needle` appear in order in `text`; typo tolerance for a label only. */
function inOrder(needle: string, text: string): boolean {
  let cursor = 0
  for (const character of text.toLowerCase()) if (character === needle[cursor]) cursor += 1
  return cursor === needle.length
}

/**
 * The score of one entry for a query, or 0. A label hit ranks highest; a curated keyword ranks
 * just under it; the section name only counts when it literally contains the query, so a long
 * name cannot match by scattering letters.
 */
export function scoreSetting(query: string, entry: SettingsSearchEntry): number {
  const needle = query.trim().toLowerCase()
  if (needle.length === 0) return 0
  const label = Math.max(textScore(needle, entry.label), textScore(needle, entry.title))
  let keyword = 0
  for (const candidate of entry.keywords) {
    const score = textScore(needle, candidate)
    if (score > keyword) keyword = score
  }
  // A synonym ranks with a label but a label that is the term wins a tie.
  const best = Math.max(label, keyword > 0 ? keyword - 1 : 0)
  if (best > 0) return best
  if (needle.length >= 3 && inOrder(needle, entry.label)) return 40
  const section = settingsSectionName(entry.section).toLowerCase()
  return section.includes(needle) ? 20 : 0
}

/** The best matches for a query, best first. Entries tie-break on their title. */
export function searchSettings(query: string, limit = 6): readonly SettingsSearchEntry[] {
  return searchable()
    .map((entry) => ({ entry, score: scoreSetting(query, entry) }))
    .filter(({ score }) => score > 0)
    .toSorted((a, b) => b.score - a.score || a.entry.title.localeCompare(b.entry.title))
    .slice(0, limit)
    .map(({ entry }) => entry)
}

/** The lowest score a label, title or keyword earns by containing the query (a synonym's 70 − 1). */
const TEXT_MATCH = 69

/** 0 for a label, title or keyword match, 1 for a section name match, 2 for letters in order. */
const tier = (score: number) => (score >= TEXT_MATCH ? 0 : score === 20 ? 1 : 2)

/**
 * The Settings sidebar's results: only the closest kind of match there is. Entries whose label,
 * title or a keyword contains the query (or a word starting with it) win; failing those, entries
 * of a section whose name contains it; failing those, labels with the query's letters in order.
 */
export function searchSettingsStrict(query: string, limit = 12): readonly SettingsSearchEntry[] {
  const scored = searchable()
    .map((entry) => ({ entry, score: scoreSetting(query, entry) }))
    .filter(({ score }) => score > 0)
  const best = Math.min(...scored.map(({ score }) => tier(score)))
  return scored
    .filter(({ score }) => tier(score) === best)
    .toSorted((a, b) => b.score - a.score || a.entry.title.localeCompare(b.entry.title))
    .slice(0, limit)
    .map(({ entry }) => entry)
}

/** The palette result id for an entry, and the entry an id names. */
export const settingResultId = (entry: SettingsSearchEntry) => `setting:${entry.id}`
export const settingForResultId = (id: string): SettingsSearchEntry | undefined =>
  id.startsWith('setting:') ? searchable().find((entry) => `setting:${entry.id}` === id) : undefined
