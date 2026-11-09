// Bun test preload: on CI, give each test 30 seconds instead of bun's 5-second default.
// The self-hosted Mac runner runs several pipelines at once, and tests that spawn builds, git or
// Python pass well within their limits on a quiet machine but miss 5 seconds under that load.
// Locally the default stays, so a test that slows down is still noticed.
import { setDefaultTimeout } from 'bun:test'

if (process.env['CI'] === 'true') setDefaultTimeout(30_000)
