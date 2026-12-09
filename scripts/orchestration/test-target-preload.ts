// Bun test preload: refuse to start a test process whose database or server
// target is not local (see scripts/orchestration/test-target-guard.mjs).
import { assertLocalTestTargets } from './test-target-guard.mjs'

assertLocalTestTargets()

import { ensureZstd } from '../tooling/zstd-shim'

ensureZstd()

// On CI, raise bun's per-test timeout (see ci-test-timeout.ts).
import '../ci/ci-test-timeout'
