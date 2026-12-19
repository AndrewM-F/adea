// Builds the `adea` CLI artifact for the platform it runs on (docs/specs/adea-cli.md, "Artifact").
//
// The implementation lives in the host module scripts/desktop/cli.ts, where its IO runs on Effect;
// the desktop shell never imports Effect, so this entry only re-exports it and runs `main`.
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { main } from '../../../scripts/desktop/cli.ts'

export {
  buildCliArtifact,
  cliArtifactName,
  cliLauncher,
  type BuildCliArtifactOptions,
} from '../../../scripts/desktop/cli.ts'

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2))
}
