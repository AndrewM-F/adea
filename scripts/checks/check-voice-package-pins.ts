import { Effect } from 'effect'
import { join } from 'node:path'

import { hostNative, hostSync, runHostEffect, runHostMain } from '../tooling/host-effect.ts'

const framework = '@adea-ai/app-framework'
const voice = '@adea-ai/voice'
const exact = /^\d+\.\d+\.\d+$/
const apps = ['apps/desktop', 'apps/web'] as const

type Manifest = { name?: string; version?: string; dependencies?: Record<string, string> }
type DependencyLock = {
  workspaces?: Record<string, Manifest>
  packages?: Record<string, [string, unknown, Manifest, string]>
}

export function checkVoicePins(
  installed: Manifest,
  manifests: Record<(typeof apps)[number], Manifest>,
  lock: DependencyLock
) {
  const frameworkVersion = installed.version
  const voiceVersion = installed.dependencies?.[voice]
  if (
    installed.name !== framework ||
    !frameworkVersion ||
    !exact.test(frameworkVersion) ||
    !voiceVersion ||
    !exact.test(voiceVersion)
  ) {
    throw new Error('The installed Framework must name one exact Voice dependency.')
  }

  for (const app of apps) {
    for (const manifest of [manifests[app], lock.workspaces?.[app]]) {
      if (
        manifest?.dependencies?.[framework] !== frameworkVersion ||
        manifest?.dependencies?.[voice] !== voiceVersion
      ) {
        throw new Error(`${app}: Framework and Voice must be updated together.`)
      }
    }
  }
  const packages = Object.entries(lock.packages ?? {})
  const frameworkPins = packages.filter(
    ([key]) => key === framework || key.endsWith('/' + framework)
  )
  if (
    !lock.packages?.[framework] ||
    frameworkPins.some(
      ([, pin]) =>
        pin?.[0] !== `${framework}@${frameworkVersion}` ||
        pin?.[2]?.dependencies?.[voice] !== voiceVersion
    )
  ) {
    throw new Error('The lock must resolve the exact installed Framework and its Voice dependency.')
  }

  const voicePins = packages.filter(([key]) => key === voice || key.endsWith('/' + voice))
  if (
    voicePins.length !== 1 ||
    voicePins[0]?.[0] !== voice ||
    voicePins[0]?.[1]?.[0] !== `${voice}@${voiceVersion}`
  ) {
    throw new Error('The lock must resolve exactly one compatible Voice copy.')
  }
}

const readJson = (path: string) => hostNative((): Promise<Manifest> => Bun.file(path).json())

/** Reads the installed Framework, both app manifests and the lock, and checks their pins. */
export const checkInstalledVoicePinsEffect = (root = '.') =>
  Effect.gen(function* () {
    const installed = yield* readJson(join(root, 'node_modules', framework, 'package.json'))
    const desktop = yield* readJson(join(root, apps[0], 'package.json'))
    const web = yield* readJson(join(root, apps[1], 'package.json'))
    const lockText = yield* hostNative(() => Bun.file(join(root, 'bun.lock')).text())
    const lock = Bun.JSONC.parse(lockText) as DependencyLock
    yield* hostSync(() =>
      checkVoicePins(installed, { 'apps/desktop': desktop, 'apps/web': web }, lock)
    )
  })

/** Reads the installed Framework, both app manifests and the lock, and checks their pins. */
export function checkInstalledVoicePins(root = '.'): Promise<void> {
  return runHostEffect(checkInstalledVoicePinsEffect(root))
}

if (import.meta.main) await runHostMain(checkInstalledVoicePinsEffect())
