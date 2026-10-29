import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { allReleases, githubApi } from './release-control.mjs'

// The release maintenance workflow runs on Linux; its fake gh launcher uses POSIX shell.
test(
  'GitHub API handles large paginated JSON and fails closed on errors',
  { skip: process.platform === 'win32' },
  () => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-gh-test-'))
    const oldPath = process.env.PATH
    try {
      const fixture = join(dir, 'fixture.cjs')
      writeFileSync(
        fixture,
        `
const endpoint = process.argv[3]
if (endpoint.includes('oversized')) process.stdout.write(JSON.stringify('x'.repeat(65 * 1024 * 1024)))
else if (endpoint.includes('malformed')) process.stdout.write('{invalid')
else if (endpoint.includes('missing')) { process.stderr.write('HTTP 404'); process.exit(1) }
else if (endpoint.includes('error')) { process.stderr.write('HTTP 500'); process.exit(1) }
else if (endpoint.includes('&page=1')) process.stdout.write(JSON.stringify(Array.from({length: 100}, (_, id) => ({id, body: 'x'.repeat(12000)}))))
else if (endpoint.includes('&page=2')) process.stdout.write(JSON.stringify([{id: 100}]))
else process.exit(2)
`
      )
      const gh = join(dir, 'gh')
      writeFileSync(gh, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`)
      chmodSync(gh, 0o755)
      process.env.PATH = `${dir}:${oldPath}`
      const releases = allReleases()
      assert.equal(releases.length, 101)
      assert.equal(releases[0].body.length, 12000)
      assert.equal(releases[100].id, 100)
      assert.equal(githubApi('missing'), null)
      assert.throws(() => githubApi('missing', 'POST'))
      assert.throws(() => githubApi('error'))
      assert.throws(
        () => githubApi('oversized'),
        (error: any) => error.code === 'ENOBUFS'
      )
      assert.throws(() => githubApi('malformed'), SyntaxError)
    } finally {
      if (oldPath === undefined) delete process.env.PATH
      else process.env.PATH = oldPath
      rmSync(dir, { recursive: true, force: true })
    }
  }
)
