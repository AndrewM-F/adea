// Cloud-origin scan for the desktop lane.
//
// The desktop's core security invariant is that the app talks only to the
// exact cloud origin baked in at build time. One JavaScript module owns the
// literal (`apps/desktop/scripts/cloud-config.ts`); `scripts/client.mjs`
// validates it and passes it into the web app's desktop build, which injects it
// as `__ADEA_DESKTOP_CLOUD_ORIGIN__`. The shell never restates it. Any other
// `https://…` literal in the scanned desktop client files is a silent widening
// of that invariant, so this scanner fails the build on every origin that is
// not the owning module's canonical constant or an explicitly baselined
// exception. Test code and comment lines are out of scope.

import { Effect } from 'effect'
import { readFile, readdir, stat } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  type HostOperationFailure,
  hostNative,
  runHostEffect,
  runHostMain,
} from '../tooling/host-effect.ts'

/** Files and directories whose origin literals are part of the scan. */
const SCAN_ROOTS: readonly string[] = [
  'apps/desktop/shell',
  'apps/desktop/scripts',
  'apps/web/vite.desktop.config.ts',
  'apps/web/src/lib/desktop-bridge.ts',
  'apps/web/src/lib/desktop-local-content.ts',
  'apps/web/src/lib/desktop-platform-services.ts',
  'apps/web/src/lib/desktop-private-content.ts',
  'apps/web/src/lib/desktop-runtime.ts',
  'apps/web/src/lib/desktop-update.ts',
  'apps/web/src/lib/desktop-workspace-session.ts',
  'apps/web/src/components/desktop-workspace-entry.tsx',
  'apps/web/src/components/workspace-navigation.tsx',
  'apps/web/src/components/workspace-navigation-entry.tsx',
]
const SCAN_EXTENSIONS: readonly string[] = ['.ts', '.tsx', '.mjs', '.js', '.json', '.html']
/** Build output and dependency trees never ship as source. */
const SKIP_DIRECTORIES: ReadonlySet<string> = new Set([
  'node_modules',
  'dist',
  'dist-desktop',
  'dist-cli',
  '.hutch',
  'build',
  'artifacts',
  '.turbo',
])

/** The one module allowed to name the canonical cloud origin. */
export const CLOUD_ORIGIN_SOURCE = 'apps/desktop/scripts/cloud-config.ts'

const ORIGIN_LITERAL = /https?:\/\/[A-Za-z0-9.-]+(?::\d+)?/g

/** One origin literal that is allowed, and the reason it is. */
export interface AllowedOrigin {
  origin: string
  reason: string
}

/** One origin literal outside the allowlist. */
export interface OriginViolation {
  file: string
  line: number
  origin: string
  literal: string
}

/**
 * Origins that are allowed to appear literally outside the owning module, each
 * with the reason it cannot come from the canonical constant. Keep this list
 * short: every entry is an exception to the single-origin invariant.
 */
export const BASELINED_ORIGINS: readonly (AllowedOrigin & { files?: readonly string[] })[] = [
  {
    origin: 'https://api.telegram.org',
    reason:
      "Telegram's Bot API, which the shell's local agent messaging connector calls only for a chat the person connected with their own bot token (shell process, never the webview)",
    files: ['apps/desktop/shell/src/local-agent/messaging/telegram.ts'],
  },
  {
    origin: 'https://t.me',
    reason:
      "the bot's start link the connector returns for the person to open in Telegram when linking a private chat; the shell never fetches it",
    files: ['apps/desktop/shell/src/local-agent/messaging/connector.ts'],
  },
  {
    origin: 'https://slack.com',
    reason:
      "Slack's Web API and Socket Mode handshake, which the shell's messaging gateway calls only for the direct message a person paired with their own Slack app's tokens (shell process, never the webview)",
    files: ['apps/desktop/shell/src/local-agent/messaging/slack.ts'],
  },
  {
    origin: 'https://discord.com',
    reason:
      "Discord's REST API and Gateway lookup, which the shell's messaging gateway calls only for the direct message a person paired with their own private bot, plus the bot profile link the connector returns for the person to open (shell process, never the webview)",
    files: [
      'apps/desktop/shell/src/local-agent/messaging/discord.ts',
      'apps/desktop/shell/src/local-agent/messaging/connector.ts',
    ],
  },
  {
    origin: 'https://gitlab.com',
    reason:
      'the project address Discord requires inside its DiscordBot User-Agent header; the shell never fetches it',
    files: ['apps/desktop/shell/src/local-agent/messaging/discord.ts'],
  },
  {
    origin: 'https://registry.npmjs.org',
    reason: 'the shell reads public package metadata for user-installed harness version checks',
    files: ['apps/desktop/shell/src/dev-runtime/harness/update.ts'],
  },
  {
    origin: 'https://storage.googleapis.com',
    reason:
      "Chrome for Testing's store the shell process downloads the sha256-pinned headless shell from on first use, when the machine has no Chromium of its own (never the webview)",
    files: ['apps/desktop/shell/src/dev-runtime/browser/headless-shell-pin.json'],
  },
  {
    origin: 'https://archive.invalid',
    reason: 'a reserved base for parsing a relative archive path; never requested',
    files: ['apps/desktop/shell/src/local-agent/legacy-archive.ts'],
  },
  {
    origin: 'http://local.invalid',
    reason: 'a reserved base for parsing a relative request path; never requested',
    files: ['apps/desktop/shell/src/local-agent/roam-pilot.ts'],
  },
  {
    origin: 'https://dl.earendil.com',
    reason:
      "Pi Roam's release host the shell process downloads the sha256-pinned runtime from on first use (never the webview)",
    files: ['apps/desktop/shell/src/pi-device/roam-runtime-pin.json'],
  },
  {
    origin: 'https://api.github.com',
    reason: 'the release feed the desktop update check polls (shell process, never the webview)',
  },
  {
    origin: 'https://github.com',
    reason: 'the releases page the desktop update flow opens for manual install (shell process)',
  },
  {
    origin: 'https://releases.adea.ai',
    reason:
      'the pinned managed-Pi archive the shell process downloads for the zero-config install (never the webview)',
  },
  {
    origin: 'https://releases.herdr.dev',
    reason:
      'the release store the desktop build downloads the sha256-pinned Herdr Core archive from (build script, never the webview or the running app)',
  },
  {
    origin: 'https://app.gitbutler.com',
    reason:
      "GitButler's installer-info endpoint the shell process reads only after the user consents to installing GitButler (never the webview)",
  },
  {
    origin: 'https://dl.flathub.org',
    reason:
      "Flathub's repository file, which Linux's `flatpak remote-add --user` reads only after the user consents to installing GitButler (a flatpak child process, never the webview)",
    files: ['apps/desktop/shell/src/gitbutler/compat.json'],
  },
  {
    origin: 'https://git-scm.com',
    reason:
      "Git's download page, shown to the person as an execution prerequisite's link or command to copy (#330); the shell never fetches it",
    files: ['apps/desktop/shell/src/prerequisites/compat.json'],
  },
  {
    origin: 'https://docs.docker.com',
    reason:
      "Docker Sandboxes' install page, shown to the person as an execution prerequisite's link or command to copy (#330); the shell never fetches it",
    files: ['apps/desktop/shell/src/prerequisites/compat.json'],
  },
  {
    origin: 'https://get.docker.com',
    reason:
      "Docker's apt repository script, inside the Ubuntu install command, shown to the person as an execution prerequisite's link or command to copy (#330); the shell never fetches it",
    files: ['apps/desktop/shell/src/prerequisites/compat.json'],
  },
  {
    origin: 'https://aur.archlinux.org',
    reason:
      "The Arch User Repository page of Docker Sandboxes' `docker-sbx` package, shown to the person as an execution prerequisite's link or command to copy (#329); the shell never fetches it",
    files: ['apps/desktop/shell/src/prerequisites/compat.json'],
  },
  {
    origin: 'https://gitbutler.com',
    reason:
      "GitButler's website, shown to the person as an execution prerequisite's link or command to copy (#330); the shell never fetches it",
    files: ['apps/desktop/shell/src/prerequisites/compat.json'],
  },
  {
    origin: 'https://api.anthropic.com',
    reason:
      "the subscription usage the shell process reads with the user's own Claude Code sign-in for Usage limits (never the webview)",
    files: ['apps/desktop/shell/src/usage-limits.ts'],
  },
  {
    origin: 'https://chatgpt.com',
    reason:
      "the subscription usage the shell process reads with the user's own Codex sign-in for Usage limits (never the webview)",
    files: ['apps/desktop/shell/src/usage-limits.ts'],
  },
  {
    origin: 'https://cursor.com',
    reason:
      "the subscription usage the shell process reads with the user's own Cursor sign-in for Usage limits, and the public installer script that names Cursor's newest build for harness version checks (never the webview)",
    files: [
      'apps/desktop/shell/src/usage-limits.ts',
      'apps/desktop/shell/src/dev-runtime/harness/update.ts',
    ],
  },
  {
    origin: 'https://opencode.ai',
    reason:
      "the subscription usage the shell process reads with the user's own OpenCode sign-in for Usage limits (never the webview)",
    files: ['apps/desktop/shell/src/usage-limits.ts'],
  },
  {
    origin: 'https://models.dev',
    reason:
      'the public model price catalog the shell process reads for Usage costs, cached for a day (never the webview)',
    files: ['apps/desktop/shell/src/dev-runtime/usage/online-prices.ts'],
  },
  {
    origin: 'https://skills.sh',
    reason:
      'the anonymous skill keyword search the shell process reads for Plugins > Skills, no account or telemetry (never the webview)',
    files: ['apps/desktop/shell/src/dev-runtime/skills/search.ts'],
  },
  {
    origin: 'https://adea.dev',
    reason:
      'the release store the desktop build stages the sha256-pinned pi-host bundle from (build script, never the webview)',
  },
  {
    origin: 'https://docs.jj-vcs.dev',
    reason:
      'a schema name jj writes on the first line of its own settings file, which the prompt compares as text and never fetches',
    files: ['apps/desktop/shell/src/dev-runtime/terminal/shell-integration.ts'],
  },
  {
    origin: 'https://jj-vcs.github.io',
    reason:
      'a schema name jj writes on the first line of its own settings file, which the prompt compares as text and never fetches',
    files: ['apps/desktop/shell/src/dev-runtime/terminal/shell-integration.ts'],
  },
]

// These opt-in balance reads use only the user's own provider key. No renderer,
// arbitrary URL, or redirect is allowed. Match full paths, not provider origins.
const CREDIT_USAGE_SOURCE = 'apps/desktop/shell/src/usage-limits.ts'
const CREDIT_USAGE_ENDPOINTS = new Set([
  'https://api.minimax.io/backend/account/token_plan/remains_percent',
  'https://api.deepseek.com/user/balance',
  'https://openrouter.ai/api/v1/key',
  'https://openrouter.ai/api/v1/credits',
  'https://api.moonshot.ai/v1/users/me/balance',
  'https://api.kilo.ai/api/profile/balance',
])

export function isDesktopCreditUsageEndpoint(file: string, literal: string): boolean {
  return file === CREDIT_USAGE_SOURCE && CREDIT_USAGE_ENDPOINTS.has(literal)
}

/** Read the canonical origin from the module that owns it. */
export const canonicalCloudOriginEffect = (root: string) =>
  hostNative(() => readFile(join(root, CLOUD_ORIGIN_SOURCE), 'utf8')).pipe(
    Effect.map((source) => /const\s+DEFAULT_CLOUD_ORIGIN\s*=\s*'([^']+)'/.exec(source)?.[1])
  )

/** Read the canonical origin from the module that owns it. */
export function canonicalCloudOrigin(root: string): Promise<string | undefined> {
  return runHostEffect(canonicalCloudOriginEffect(root))
}

function originOf(literal: string): string {
  return new URL(literal).origin
}

/**
 * Origins that are not cloud origins at all: the shell's own loopback server
 * and the loopback development server the client is built against.
 */
export function isLoopbackOrigin(origin: string): boolean {
  const { hostname, protocol } = new URL(origin)
  return (
    protocol === 'http:' &&
    (hostname === '127.0.0.1' ||
      hostname === 'localhost' ||
      hostname === '[::1]' ||
      hostname.endsWith('.localhost'))
  )
}

/**
 * The allowlist that applies to one scanned file. The canonical cloud origin is
 * only allowed where it is defined; every other file has to import it.
 */
export function allowedOriginsFor(
  file: string,
  canonical: string | undefined
): readonly AllowedOrigin[] {
  const baselined = BASELINED_ORIGINS.filter((entry) => !entry.files || entry.files.includes(file))
  if (file === CLOUD_ORIGIN_SOURCE) {
    return [
      {
        // A scan that could not read the owning module's literal has no canonical origin to
        // allow, and the empty origin is refused when the allowlist is resolved.
        origin: canonical ?? '',
        reason: 'the canonical cloud origin, defined in this module',
      },
      ...baselined,
    ]
  }
  return [...baselined]
}

/**
 * Every origin literal in one source file that is not allowed. Pure, so the
 * gate's own behaviour is testable.
 */
export function scanSource(
  source: string,
  file: string,
  allowedOrigins: readonly AllowedOrigin[]
): OriginViolation[] {
  const allowed = new Set(allowedOrigins.map((entry) => originOf(entry.origin)))
  const violations: OriginViolation[] = []

  for (const [index, line] of source.split('\n').entries()) {
    const trimmed = line.trim()
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue
    if (trimmed.startsWith('"$schema"')) continue

    for (const match of line.matchAll(ORIGIN_LITERAL)) {
      const literal = match[0]
      const endpointStart = match.index + literal.length
      const suffix = /^[^\s'"`)]+/.exec(line.slice(endpointStart))?.[0] ?? ''
      if (isDesktopCreditUsageEndpoint(file, literal + suffix)) continue
      let origin: string
      try {
        origin = originOf(literal)
      } catch {
        continue
      }
      if (allowed.has(origin) || isLoopbackOrigin(origin)) continue
      violations.push({ file, line: index + 1, origin, literal: literal.trim() })
    }
  }
  return violations
}

/** Every scanned source file under a path, depth first; a scanned path may be a file itself. */
function sourceFilesEffect(directory: string): Effect.Effect<string[]> {
  return Effect.gen(function* () {
    const entries = yield* hostNative(() => readdir(directory, { withFileTypes: true })).pipe(
      Effect.orElseSucceed(() => undefined)
    )
    if (!entries) {
      // A scanned path may be a file rather than a directory.
      const info = yield* hostNative(() => stat(directory)).pipe(
        Effect.orElseSucceed(() => undefined)
      )
      return info?.isFile() && SCAN_EXTENSIONS.some((extension) => directory.endsWith(extension))
        ? [directory]
        : []
    }
    const found: string[] = []
    for (const entry of entries) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRECTORIES.has(entry.name)) continue
        found.push(...(yield* sourceFilesEffect(path)))
        continue
      }
      if (entry.isFile() && SCAN_EXTENSIONS.some((extension) => entry.name.endsWith(extension))) {
        found.push(path)
      }
    }
    return found
  })
}

/** Scan the desktop shell for origin literals outside the allowlist. */
export const scanDesktopOriginsEffect = (
  root: string,
  canonical: string | undefined
): Effect.Effect<OriginViolation[], HostOperationFailure> =>
  Effect.gen(function* () {
    const violations: OriginViolation[] = []
    for (const scanRoot of SCAN_ROOTS) {
      for (const path of yield* sourceFilesEffect(join(root, scanRoot))) {
        // Test files and fixtures name hostile origins on purpose.
        const segments = relative(root, path).split(sep)
        const name = segments.at(-1) ?? ''
        if (
          segments.includes('tests') ||
          /\.test\.[cm]?[jt]sx?$/.test(name) ||
          /\.spec\.[cm]?[jt]sx?$/.test(name)
        ) {
          continue
        }
        const file = segments.join('/')
        // The packaged evidence lane's scripts name hostile SSRF targets on
        // purpose (the refusal matrix proves the gate rejects them); they are
        // offline proof tooling, never shipped in the shell.
        if (file.startsWith('apps/desktop/shell/scripts/packaged-')) continue
        const source = yield* hostNative(() => readFile(path, 'utf8'))
        violations.push(...scanSource(source, file, allowedOriginsFor(file, canonical)))
      }
    }
    return violations
  })

/** Scan the desktop shell for origin literals outside the allowlist. */
export function scanDesktopOrigins(
  root: string,
  canonical: string | undefined
): Promise<OriginViolation[]> {
  return runHostEffect(scanDesktopOriginsEffect(root, canonical))
}

/** The command: prints every violation and fails, or names the canonical origin. */
export const mainEffect = (root: string) =>
  Effect.gen(function* () {
    const canonical = yield* canonicalCloudOriginEffect(root)
    const violations = yield* scanDesktopOriginsEffect(root, canonical)
    if (violations.length > 0) {
      for (const violation of violations) {
        console.error(`${violation.file}:${violation.line} ${violation.literal}`)
      }
      console.error(`check-desktop-origins: ${violations.length} origin violation(s)`)
      process.exit(1)
    }
    console.log(`check-desktop-origins: ok (canonical origin ${canonical})`)
  })

// `node scripts/checks/check-desktop-origins.ts` runs the scan; importing the module
// from the boundary gate only reads its exports.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runHostMain(mainEffect(resolve(fileURLToPath(import.meta.url), '../../..')))
}
