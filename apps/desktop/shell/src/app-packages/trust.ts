// The owner's trust choices for downloaded apps, and an organization's app policy.
//
// Publishers: the first install from a publisher a downloaded app names asks the owner to trust
// it; later installs from that publisher don't ask again. A link's publisher is the site it came
// from (on GitHub and GitLab.com, the project) and a third-party app's is its repository, since
// anyone can type a name into a manifest.
//
// Full access: a downloaded app the owner switches to Full access loads in Adea's window and its
// background process runs without the sandbox, like Adea's own apps. Uninstalling forgets it.
//
// Policy: an administrator's `policy.json` (/etc/adea on Linux, /Library/Application Support/Adea
// on macOS, %ProgramData%\Adea on Windows) can limit installs to listed apps and sources, and
// turn Full access off. A policy file that can't be read limits installs to nothing new.
import { fromHost } from '../flatpak-host'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { writeFileDurably } from '../durable-file'
import { isRecord } from '../is-record'
import { readStateFile } from '../state-file'
import { isAppId } from './manifest'

const TRUST_FILE = 'app-trust.json'

/** The key a publisher is trusted under: the source and who it names as the publisher. */
export function publisherKey(
  input: Readonly<{ source: string; publisher: string; origin?: string; repository?: string }>
): string {
  if (input.repository) return `${input.source}:${input.repository}`
  if (input.origin) {
    try {
      return `${input.source}:${new URL(input.origin).origin}`
    } catch {
      // A folder path: trusted by the name it gives.
    }
  }
  return `${input.source}:${input.publisher}`
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []

function readTrust(path: string): { publishers: string[]; fullAccess: string[] } {
  const raw = readStateFile(path, {})
  if (!isRecord(raw)) return { publishers: [], fullAccess: [] }
  return {
    publishers: strings(raw.publishers),
    fullAccess: strings(raw.fullAccess).filter(isAppId),
  }
}

export function createAppTrustStore(root: string) {
  const path = join(root, TRUST_FILE)
  const read = readTrust(path)
  let publishers: ReadonlySet<string> = new Set(read.publishers)
  let fullAccess: ReadonlySet<string> = new Set(read.fullAccess)
  /** A choice holds only once it is saved. */
  const save = (next: Readonly<{ publishers?: Set<string>; fullAccess?: Set<string> }>) => {
    const chosen = { publishers, fullAccess, ...next }
    writeFileDurably(
      path,
      JSON.stringify({
        publishers: [...chosen.publishers].toSorted(),
        fullAccess: [...chosen.fullAccess].toSorted(),
      }),
      { mode: 0o600, directoryMode: 0o700 }
    )
    ;({ publishers, fullAccess } = chosen)
  }
  return {
    publisherTrusted: (key: string) => publishers.has(key),
    trustPublisher(key: string): void {
      if (publishers.has(key)) return
      save({ publishers: new Set([...publishers, key]) })
    },
    fullAccess: (id: string) => fullAccess.has(id),
    setFullAccess(id: string, on: boolean): void {
      if (on === fullAccess.has(id)) return
      const next = new Set(fullAccess)
      if (on) next.add(id)
      else next.delete(id)
      save({ fullAccess: next })
    },
  }
}

/** What an organization's policy allows; `managed` is false where no policy file exists. */
export type AppPolicy = Readonly<{
  managed: boolean
  /** App ids that may be installed; undefined allows any. */
  apps?: ReadonlySet<string>
  /** Source ids apps may come from (`link` and `local` included); undefined allows any. */
  sources?: ReadonlySet<string>
  /** False turns Full access off for every downloaded app. */
  fullAccess: boolean
  /** The file was there but couldn't be read: nothing new installs. */
  invalid?: true
}>

export const UNMANAGED_POLICY: AppPolicy = { managed: false, fullAccess: true }

/** Where an administrator puts the policy file on each platform. */
export function appPolicyPath(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>
): string {
  if (platform === 'darwin') return '/Library/Application Support/Adea/policy.json'
  if (platform === 'win32') return join(env.ProgramData ?? 'C:\\ProgramData', 'Adea', 'policy.json')
  return fromHost('/etc/adea/policy.json')
}

/** A policy list: undefined when absent, null when it isn't a list of strings. */
function policyList(value: unknown): Set<string> | undefined | null {
  if (value === undefined) return undefined
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
    ? new Set(value as string[])
    : null
}

/**
 * `{"apps": {"allow": [ids], "sources": [ids], "fullAccess": false}}`. Every key is optional;
 * an unknown shape fails closed.
 */
export function readAppPolicy(path: string): AppPolicy {
  if (!existsSync(path)) return UNMANAGED_POLICY
  const closed: AppPolicy = {
    managed: true,
    apps: new Set(),
    sources: new Set(),
    fullAccess: false,
    invalid: true,
  }
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return closed
    const apps = (raw as Record<string, unknown>).apps ?? {}
    if (!apps || typeof apps !== 'object' || Array.isArray(apps)) return closed
    const { allow, sources, fullAccess } = apps as Record<string, unknown>
    const allowed = policyList(allow)
    const allowedSources = policyList(sources)
    if (allowed === null || allowedSources === null) return closed
    if (fullAccess !== undefined && typeof fullAccess !== 'boolean') return closed
    return {
      managed: true,
      ...(allowed ? { apps: allowed } : {}),
      ...(allowedSources ? { sources: allowedSources } : {}),
      fullAccess: fullAccess ?? true,
    }
  } catch {
    return closed
  }
}

/** Whether the policy lets an app from a source be installed or run. */
export function policyAllows(policy: AppPolicy, source: string, id: string): boolean {
  return (
    (policy.apps === undefined || policy.apps.has(id)) &&
    (policy.sources === undefined || policy.sources.has(source))
  )
}
