import { expect, test } from 'bun:test'
import { resolve } from 'node:path'

// The native lease is a macOS/Unix file-descriptor contract. Its controls use
// real temporary directories, flock and a synthetic child, never an app.
test.skipIf(process.platform === 'win32')(
  'native acceptance lease filesystem controls',
  () => {
    const root = resolve(import.meta.dir, '../../..')
    const run = Bun.spawnSync(
      [
        'python3',
        '-m',
        'unittest',
        'installed_app_native_lease_test',
        'installed_app_package_stage_test',
        'installed_app_package_receipt_test',
        'installed_app_launcher_fixture_test',
        '-v',
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          PYTHONPATH: resolve(root, 'scripts/installed-app'),
          PYTHONDONTWRITEBYTECODE: '1',
        },
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 60_000,
      }
    )
    expect({ exitCode: run.exitCode, stderr: run.stderr.toString() }).toMatchObject({ exitCode: 0 })
    expect(run.stderr.toString()).toMatch(/Ran [1-9]\d* tests?/)
    // The Python controls take about 5s idle and over 10s on a saturated CI
    // runner, so spawnSync allows them 60s and the Bun timeout outlasts it.
  },
  90_000
)
