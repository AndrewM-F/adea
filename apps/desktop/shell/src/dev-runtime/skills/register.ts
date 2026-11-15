// `dev.skills.installed`: the skills installed on this machine, for Plugins › Skills. A local
// read with no account behind it; the scan is kept briefly so reopening the tab does not rescan.
import type {
  DevOperation,
  InstalledSkillsSnapshot,
} from '../../../../../../packages/types/src/dev-runtime'
import { devOperationDecoders } from '../../../../../../packages/types/src/dev-runtime'
import type { ChannelAuthority } from '../channel/authority'
import { scanInstalledSkills } from './scan'

const CACHE_MS = 30_000

export function registerSkillsRuntime(
  input: Readonly<{
    authority: ChannelAuthority
    scan?: typeof scanInstalledSkills
    now?: () => number
  }>
): readonly DevOperation[] {
  const scan = input.scan ?? scanInstalledSkills
  const now = input.now ?? Date.now
  let cached: { at: number; snapshot: Promise<InstalledSkillsSnapshot> } | undefined
  input.authority.registerCommandProvider('dev.skills.installed', async (command) => {
    devOperationDecoders['dev.skills.installed'].request(command.body)
    if (!cached || now() - cached.at > CACHE_MS) {
      const at = now()
      const snapshot = scan().then((skills) => ({
        skills,
        observedAt: new Date(at).toISOString(),
      }))
      cached = { at, snapshot }
      // A failed scan is not kept.
      snapshot.catch(() => {
        if (cached?.snapshot === snapshot) cached = undefined
      })
    }
    try {
      return await cached.snapshot
    } catch (error) {
      throw {
        code: 'unavailable',
        retryable: true,
        message: error instanceof Error ? error.message : 'skills could not be read',
      }
    }
  })
  return ['dev.skills.installed']
}
