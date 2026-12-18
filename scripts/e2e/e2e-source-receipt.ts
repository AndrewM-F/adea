#!/usr/bin/env node
// The source receipt of the E2E shards: what this job actually ran, as bytes.
//
//   node scripts/e2e/e2e-source-receipt.ts <receipt-file>
//
// The fleet compares this product lane with the test-suite's copies of these specs, and the two are
// not the same tree: 12 of the 56 snapshot files differ in content while every path and count
// matches. Path and count therefore cannot tell them apart, and neither can a merge in the other
// repository. This writes the evidence that can: the revision this shard checked out and the SHA-256
// of each snapshot present when it ran.
//
// It runs before Playwright, so a later test failure still leaves the record. This describes
// bytes present in the checkout, not which individual assertions consumed them.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { Effect } from 'effect'
import { hostSync, runHostSync } from '../tooling/host-effect.ts'

const SPEC_PATH = 'apps/web/e2e'
// Playwright keeps each spec's images beside it in a `<spec>-snapshots` folder, flat or grouped by
// platform, so the walk keeps descending once it is inside one.
const SNAPSHOT_FOLDER = /-snapshots$/
// Keeps the artifact small: the digest map is published with the job.
const MAX_SNAPSHOTS = 500

const snapshots = (root: string) =>
  hostSync(() => {
    const found: string[] = []
    const walk = (dir: string, within: boolean): void => {
      const entries = readdirSync(dir, { withFileTypes: true })
      // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target; a fresh copy
      for (const entry of [...entries].sort((a, b) => (a.name < b.name ? -1 : 1))) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) {
          walk(path, within || SNAPSHOT_FOLDER.test(entry.name))
        } else if (entry.isSymbolicLink()) {
          throw new Error(
            `Cannot inventory a symbolic link under ${SPEC_PATH}: ${relative(root, path)}`
          )
        } else if (within && entry.isFile() && /\.png$/i.test(entry.name)) {
          found.push(path)
        }
      }
    }
    walk(join(root, SPEC_PATH), false)
    if (!found.length) throw new Error(`No snapshot PNGs found under ${SPEC_PATH}`)
    // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target; a fresh copy
    return [...found].sort().map((path) => relative(root, path).split('\\').join('/'))
  })

const git = (...args: readonly string[]) =>
  hostSync(() => execFileSync('git', args, { encoding: 'utf8' }).trim())

/** Writes the receipt of this shard's checkout to `receiptFile`. */
const writeReceiptEffect = (root: string, receiptFile: string, environment: NodeJS.ProcessEnv) =>
  Effect.gen(function* () {
    const revision = yield* git('rev-parse', 'HEAD')
    if (environment.CI_COMMIT_SHA && revision !== environment.CI_COMMIT_SHA) {
      return yield* hostSync(() => {
        throw new Error('Receipt checkout does not match CI_COMMIT_SHA')
      })
    }
    const index = Number(environment.E2E_SHARD_INDEX ?? environment.CI_NODE_INDEX ?? 1)
    const total = Number(environment.E2E_TOTAL_SHARDS ?? environment.CI_NODE_TOTAL ?? 1)
    if (
      !Number.isSafeInteger(index) ||
      !Number.isSafeInteger(total) ||
      index < 1 ||
      index > total
    ) {
      return yield* hostSync(() => {
        throw new Error('Invalid Chromium shard identity')
      })
    }
    const present = yield* snapshots(root)
    const kept = present.slice(0, MAX_SNAPSHOTS)
    const digests: Record<string, string> = {}
    for (const path of kept) {
      digests[path] = yield* hostSync(() =>
        createHash('sha256')
          .update(readFileSync(join(root, path)))
          .digest('hex')
      )
    }

    const receipt = {
      schema: 'adea-e2e-source-receipt/v1',
      proof_kind: 'e2e-spec-snapshot-source',
      repository: 'adea-ai/ade/adea',
      revision,
      spec_paths: [SPEC_PATH],
      snapshot_count: present.length,
      snapshot_digests_truncated: present.length > kept.length,
      snapshots: digests,
      shard: { index, total },
    }

    yield* hostSync(() => {
      mkdirSync(dirname(receiptFile), { recursive: true })
      writeFileSync(receiptFile, `${JSON.stringify(receipt, null, 1)}\n`)
    })
    console.log(
      `e2e source receipt: ${receipt.repository}@${receipt.revision.slice(0, 8)}, ` +
        `shard ${receipt.shard.index} of ${receipt.shard.total}, ${receipt.snapshot_count} snapshot file(s)`
    )
  })

runHostSync(
  writeReceiptEffect(
    process.cwd(),
    process.argv[2] ?? 'e2e-source-receipts/e2e-source-receipt.json',
    process.env
  )
)
