// ADEA's record of the skills it installed: the ownership proof update and removal need. A scope
// and name match is not ownership; a record is, and only for the folder and links it names.
// Stored owner-only in the data folder through the durable JSON store (atomic writes, fail-closed
// reads that keep a corrupt file aside instead of rewriting it).
import { join } from 'node:path'

import type {
  SkillHarness,
  SkillLicense,
  SkillScope,
  SkillSourceType,
} from '../../../../../../packages/types/src/dev-runtime'

import { createDurableJsonStore } from '../host-store'

export type ManagedSkillRecord = Readonly<{
  id: string
  name: string
  scope: SkillScope
  projectRoot?: string
  harnesses: readonly SkillHarness[]
  /** The real folder ADEA wrote. */
  targetPath: string
  /** The links ADEA created, one per harness whose folder is not the target's. */
  links: readonly Readonly<{ harness: SkillHarness; path: string }>[]
  /** The folder digest ADEA wrote; the bytes on disk must still match it for a removal. */
  digest: string
  source: Readonly<{
    input: string
    type: SkillSourceType
    url: string
    ref?: string
    commit?: string
    skillPath?: string
  }>
  license?: SkillLicense
  lockPath: string
  installedAt: string
  updatedAt: string
}>

export type SkillManifest = Readonly<{
  load(): readonly ManagedSkillRecord[]
  save(records: readonly ManagedSkillRecord[]): void
}>

export const skillManifestFile = (dataDir: string) =>
  join(dataDir, 'dev-runtime', 'skills', 'managed.json')

export function createSkillManifest(dataDir: string): SkillManifest {
  const store = createDurableJsonStore<ManagedSkillRecord>({
    file: skillManifestFile(dataDir),
    schemaVersion: 1,
    label: 'skills manifest',
  })
  return {
    load: () => store.load().records,
    save: (records) => store.save(records),
  }
}
