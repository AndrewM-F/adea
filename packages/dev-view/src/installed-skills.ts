/*
 * The skills installed on this machine, read with `dev.skills.installed` over the Dev Runtime
 * channel. A local read: it needs the desktop runtime, never an account.
 */
import { decodeInstalledSkillsSnapshot, type InstalledSkill } from '@adea-ai/types/dev-runtime'
import { devOperationMetadataFor_dev_skills_installed } from '@adea-ai/types/dev-runtime-operation-metadata'

import { buildDevCommandFromMetadata } from './browser/command-core'
import type { DevRuntimeService } from './platform'

export type { InstalledSkill }

/** Reads the installed skills, or `undefined` where no desktop runtime answers. */
export async function readInstalledSkills(
  runtime: DevRuntimeService
): Promise<readonly InstalledSkill[] | undefined> {
  const scope = runtime.preferenceScope?.()
  if (!scope) return undefined
  const reply = await runtime.execute(
    buildDevCommandFromMetadata(devOperationMetadataFor_dev_skills_installed, { scope, body: {} })
  )
  if (!reply.ok) throw new Error('Skills could not be read.')
  return decodeInstalledSkillsSnapshot(reply.value).skills
}
