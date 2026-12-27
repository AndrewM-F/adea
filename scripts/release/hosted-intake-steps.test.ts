import { expect, test } from 'bun:test'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const vendor = fileURLToPath(new URL('./vendor/hosted-desktop/', import.meta.url))
type Job = { name?: string; steps: { name?: string }[] }

function python(args: string[]) {
  const run = Bun.spawnSync(['python3', ...args], {
    cwd: vendor,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  })
  return { exitCode: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString() }
}

// A tag's code is fixed: when these names differ, that version can never be published.
test('the publishing check requires steps that the installer workflow really has', async () => {
  const workflow = Bun.YAML.parse(
    await readFile(new URL('../../.github/workflows/desktop-release.yml', import.meta.url), 'utf8')
  ) as { jobs: Record<string, Job> }
  const read = python([
    '-c',
    `import json
from hosted_desktop_release import PLATFORMS
from hosted_release_intake import required_job_steps
print(json.dumps({p: required_job_steps('adea', p) for p in ('preflight', *PLATFORMS)}))`,
  ])
  expect(read.err).toBe('')
  const required = JSON.parse(read.out) as Record<string, string[]>
  expect(Object.keys(required)).toHaveLength(6)

  const jobs = Object.entries(workflow.jobs)
  for (const [platform, steps] of Object.entries(required)) {
    const job =
      platform === 'preflight'
        ? workflow.jobs.preflight
        : (jobs.find(([, entry]) => entry.name === `Build Adea ${platform}`)?.[1] ??
          jobs.find(([, entry]) => entry.name === 'Build Adea ${{ matrix.platform }}')![1])
    const names = job.steps.map((step) => step.name)
    expect(names.filter((name) => name && steps.includes(name))).toEqual(steps)
  }
})

test('the publishing check accepts a repeated build of a lost GitHub machine', () => {
  const run = python(['-m', 'unittest', 'test_hosted_runner_retry'])
  expect(run.exitCode, run.err).toBe(0)
})
