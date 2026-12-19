// Adea's contents gate for the app archive the release workflow stages
// (`release:inspect`, before installer qualification). The framework verifies
// the installer, its embedded archive and the installed version; this checks
// what only Adea knows the bundle must carry.
//
// The implementation lives in the host module scripts/desktop/verify-release-payload.ts, where its
// IO runs on Effect; this entry only re-exports it and runs `main`.
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { main } from '../../../scripts/desktop/verify-release-payload.ts'

export {
  LINUX_INSTANCE_LOCK_GUARD,
  PLATFORM_RENDERER,
  STOCK_CEF_HELPER_SHA256,
  STOCK_NATIVE_WRAPPER_CODE_DIGEST,
  STOCK_WINDOWS_NATIVE_WRAPPER_SHA256,
  linuxActivationProvenanceBytes,
  nativeWrapperProvenanceBytes,
  verifyReleasePayload,
  type PayloadContents,
  type PayloadOptions,
} from '../../../scripts/desktop/verify-release-payload.ts'

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2))
}
