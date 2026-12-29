// Small corrections to the pinned Pi Roam release, made in Adea's own copy after its archives were
// checked. Each one belongs to one build: a new pin leaves them all out until somebody has looked
// whether that release still needs them, and roam-runtime-install.test.ts fails until then.
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { writeFileDurably } from '../durable-file'

export type RoamFix = Readonly<{ file: string; from: string; to: string }>

const PROVIDERS = 'node_modules/@earendil-works/pi-roam'
const ONLY_WORKERS = {
  from: 'worker: { gives: ["definition", "list", "typed"] }',
  to: 'worker: { gives: ["definition", "list"] }',
}

/** @public The build that `ROAM_FIXES` were written for. */
export const ROAM_FIXES_BUILD = '202612211633'

const ROAM_FIXES: readonly RoamFix[] = [
  // An OpenRouter key's saved model list left out image and classifier models, so agents lost them
  // seconds after the key was added (#496).
  {
    file: `${PROVIDERS}/plugins/providers/model-provider-account.ts`,
    from: 'return now.kind === "listed" ? now.models.map(({ model }) => model as Model<Api>) : [];',
    to: 'return now.kind === "listed" ? [...now.models.map(({ model }) => model as Model<Api>), ...(now.typed as Model<Api>[])] : [];',
  },
  // Someone who may see a place's chat models may see its image and classifier models too (#497).
  // Roam's server reads the first file, and Adea's bridge the second.
  { file: `${PROVIDERS}/plugins/providers/contract.ts`, ...ONLY_WORKERS },
  { file: `${PROVIDERS}/dist/plugins/providers/contract.js`, ...ONLY_WORKERS },
]

export const roamFixesFor = (build: string): readonly RoamFix[] =>
  build === ROAM_FIXES_BUILD ? ROAM_FIXES : []

/** Safe to repeat. Roam works without them, so a file that is not as expected stays as it is. */
export async function applyRoamFixes(folder: string, fixes: readonly RoamFix[]): Promise<void> {
  for (const { file, from, to } of fixes) {
    const path = join(folder, ...file.split('/'))
    try {
      const parts = (await readFile(path, 'utf8')).split(from)
      if (parts.length !== 2) continue
      writeFileDurably(path, parts.join(to), { mode: (await stat(path)).mode & 0o777 })
    } catch {
      // Missing or read-only.
    }
  }
}
