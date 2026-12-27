import { expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assertReleasePlan,
  expectedAssets,
  readDispatch,
  readGitlab,
  seal,
  verifyGitlabTag,
  verifyGitlabAdmission,
  type GitlabRequest,
  type ReleasePlanConfig,
  type SealedAsset,
  type VoiceLock,
} from './hosted-desktop-evidence.ts'
import { previewReleasePolicy } from '../../apps/desktop/scripts/github-release-config.ts'
import { assertCiphertextOutput } from './hosted-desktop-transport.ts'

const source = 'a'.repeat(40)
const env = {
  RELEASE_TAG: 'v1.2.3',
  SOURCE_SHA: source,
  GITLAB_PIPELINE_ID: '7',
  GITHUB_SHA: source,
  GITHUB_REF: 'refs/tags/v1.2.3',
  GITHUB_EVENT_NAME: 'workflow_dispatch',
  GITHUB_REPOSITORY: 'AndrewM-F/adea',
  GITHUB_RUN_ID: '9',
  GITHUB_RUN_ATTEMPT: '1',
  DESKTOP_PLATFORM: 'linux-arm64',
}

test('only the hosted dispatch and publisher use the scoped GitLab environment', async () => {
  const ci = Bun.YAML.parse(
    await readFile(new URL('../../.gitlab-ci.yml', import.meta.url), 'utf8')
  ) as Record<string, { environment?: unknown }>
  for (const name of ['desktop-github-dispatch', 'desktop-github-publish'])
    expect(ci[name].environment).toEqual({ name: 'github-public-installers', action: 'prepare' })
  expect(ci['desktop-github-release-admission'].environment).toBeUndefined()
})

test('Stable moves by itself on a release merge to protected main, and holds when asked', async () => {
  const ci = Bun.YAML.parse(
    await readFile(new URL('../../.gitlab-ci.yml', import.meta.url), 'utf8')
  ) as Record<string, { environment?: unknown; rules?: { if?: string; when: string }[] }>
  const { environment, rules } = ci['desktop-github-stable']
  expect(environment).toEqual({ name: 'github-public-installers', action: 'prepare' })
  expect(rules?.map(({ when }) => when)).toEqual(['never', 'on_success', 'manual', 'never'])
  expect(rules?.[0]?.if).toContain('$STABLE_PROMOTION_HELD == "true"')
  expect(rules?.[1]?.if).toContain("$CI_COMMIT_MESSAGE =~ /^Merge branch 'release-please--/")
  for (const rule of rules?.slice(1, 3) ?? []) {
    expect(rule.if).toContain('$CI_COMMIT_REF_PROTECTED == "true"')
    expect(rule.if).toContain('$CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH')
  }
})

test('the public runner artifact directory only accepts the exact age envelopes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'adea-desktop-cipher-tests-'))
  try {
    const required = ['candidate.exe']
    const artifact = join(dir, 'candidate.exe.age')
    await writeFile(join(dir, 'desktop-build.json.age'), 'age-encryption.org/v1\nfixture')
    await writeFile(artifact, 'not an encrypted file')
    await expect(assertCiphertextOutput(dir, required)).rejects.toThrow('not an age envelope')
    await writeFile(artifact, 'age-encryption.org/v1\nfixture')
    await assertCiphertextOutput(dir, required)
    await writeFile(join(dir, 'desktop-build.json'), 'plaintext')
    await expect(assertCiphertextOutput(dir, required)).rejects.toThrow('unexpected file set')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('dispatch requires one canonical tag, the exact source, repo and GitLab pipeline', () => {
  expect(readDispatch(env)).toEqual({ tag: 'v1.2.3', sourceSha: source, gitlabPipelineId: '7' })
  for (const override of [
    { RELEASE_TAG: 'v01.2.3' },
    { GITHUB_REF: 'refs/heads/main' },
    { GITHUB_EVENT_NAME: 'push' },
    { GITHUB_REPOSITORY: 'someone/adea' },
    { SOURCE_SHA: 'b'.repeat(40) },
    { GITLAB_PIPELINE_ID: '../../1' },
  ])
    expect(() => readDispatch({ ...env, ...override })).toThrow()
})

test('only the matching protected GitLab tag admits a source', async () => {
  const identity = readDispatch(env)
  const tag = { name: identity.tag, protected: true, commit: { id: identity.sourceSha } }
  await verifyGitlabTag(identity, async (url, options) => {
    expect(url).toBe('https://gitlab.com/api/v4/projects/88672280/repository/tags/v1.2.3')
    expect(options.redirect).toBe('error')
    return Response.json(tag)
  })
  await expect(
    verifyGitlabTag(identity, async () => Response.json({ ...tag, protected: false }))
  ).rejects.toThrow('protected tag')
  await expect(
    verifyGitlabTag(identity, async () => Response.json({ ...tag, commit: { id: 'b'.repeat(40) } }))
  ).rejects.toThrow('protected tag')
  await expect(
    verifyGitlabTag(identity, async () => new Response(null, { status: 404 }))
  ).rejects.toThrow('Cannot verify')
})

test('only the completed required admission job can start a hosted build', async () => {
  const identity = readDispatch(env)
  const pipeline = { id: 7, project_id: 88672280, ref: identity.tag, sha: identity.sourceSha }
  const job = {
    id: 101,
    name: 'desktop-github-release-admission',
    status: 'success',
    allow_failure: false,
    pipeline: { id: 7 },
    commit: { id: identity.sourceSha },
    artifacts: [{ file_type: 'archive' }],
  }
  const receipt = {
    schema: 'adea/hosted-desktop-admission/v1',
    app: 'adea',
    tag: identity.tag,
    sourceSha: identity.sourceSha,
    projectId: 88672280,
    pipelineId: 7,
    jobId: 101,
    qualification: 'passed',
    qualificationPipelineId: 15,
    artifactRecipient: 'age1pq1' + 'q'.repeat(1952),
    releasePolicy: previewReleasePolicy,
  }
  const fake =
    (jobs: unknown[], run: unknown = pipeline, evidence: unknown = receipt): GitlabRequest =>
    async (url) => {
      if (url.includes('/artifacts/')) {
        expect(url).toEndWith('/jobs/101/artifacts/desktop-release-admission.json')
        return Response.json(evidence)
      }
      return Response.json(url.includes('/jobs?') ? jobs : run)
    }
  expect(await verifyGitlabAdmission(identity, fake([job]))).toEqual(receipt)
  for (const refused of [
    { ...receipt, releasePolicy: 'stable' },
    { ...receipt, previewExpiresAt: '2026-12-11T22:00:00Z' },
  ])
    await expect(verifyGitlabAdmission(identity, fake([job], pipeline, refused))).rejects.toThrow(
      'authorization is absent'
    )
  for (const invalid of [
    { ...receipt, pipelineId: 8 },
    { ...receipt, jobId: 102 },
    { ...receipt, sourceSha: 'b'.repeat(40) },
    { ...receipt, qualification: 'failed' },
    { ...receipt, artifactRecipient: 'AGE-SECRET-KEY-1INVALID' },
    { ...receipt, artifactRecipient: 'age1pq1' + 'q'.repeat(1951) },
  ])
    await expect(verifyGitlabAdmission(identity, fake([job], pipeline, invalid))).rejects.toThrow(
      'did not bind this exact source and encryption recipient'
    )
  for (const jobs of [
    [],
    [job, job],
    [{ ...job, allow_failure: true }],
    [{ ...job, status: 'running' }],
    [{ ...job, artifacts: [] }],
  ]) {
    await expect(verifyGitlabAdmission(identity, fake(jobs))).rejects.toThrow('Required GitLab')
  }
  await expect(
    verifyGitlabAdmission(identity, fake([job], { ...pipeline, ref: 'main' }))
  ).rejects.toThrow('is not the admitted')
})

const timedOut = () => new DOMException('The operation timed out.', 'TimeoutError')

test('a stalled or busy GitLab read is retried, and only a final failure names its request', async () => {
  const url = 'https://gitlab.com/api/v4/projects/88672280/repository/tags/v1.2.3'
  const waits: number[] = []
  const wait = async (ms: number) => {
    waits.push(ms)
  }
  let calls = 0
  const flaky: GitlabRequest = async (_url, options) => {
    calls++
    expect(options.redirect).toBe('error')
    expect(options.signal).toBeInstanceOf(AbortSignal)
    if (calls === 1) throw timedOut()
    if (calls === 2) throw new TypeError('fetch failed')
    if (calls === 3) return new Response(null, { status: 503 })
    if (calls === 4) return new Response(null, { status: 429 })
    return Response.json({ answered: true })
  }
  expect(JSON.parse(await readGitlab(url, 'Cannot verify', flaky, wait))).toEqual({
    answered: true,
  })
  expect(waits).toEqual([2_000, 5_000, 15_000, 30_000])

  calls = 0
  const missing = async () => {
    calls++
    return new Response(null, { status: 404 })
  }
  await expect(readGitlab(url, 'Cannot verify', missing, wait)).rejects.toThrow('Cannot verify')
  expect(calls).toBe(1)

  calls = 0
  const stalled = async () => {
    calls++
    throw timedOut()
  }
  await expect(readGitlab(url, 'Cannot verify', stalled, wait)).rejects.toThrow(
    'Cannot verify: GitLab timed out after 5 attempts (' + url + ')'
  )
  expect(calls).toBe(5)
  await expect(
    readGitlab(url, 'Cannot verify', async () => Promise.reject(new Error('unexpected')), wait)
  ).rejects.toThrow('unexpected')

  const identity = readDispatch(env)
  const tag = { name: identity.tag, protected: true, commit: { id: identity.sourceSha } }
  calls = 0
  const recovers = async () => (++calls === 1 ? Promise.reject(timedOut()) : Response.json(tag))
  await verifyGitlabTag(identity, recovers, wait)
  expect(calls).toBe(2)
})

function testVoicePin(platform: string) {
  return {
    file: 'voice-' + platform + '.tar.gz',
    codeSha256: source + 'b'.repeat(24),
    sha256: 'c'.repeat(64),
  }
}

test('cannot silently drop an architecture, installer type, or pinned Intel helper', () => {
  const platforms = ['linux-x64', 'linux-arm64', 'macos-arm64', 'macos-x64', 'windows-x64']
  const cfg: ReleasePlanConfig = {
    dailyReleaseProfile: 'desktop-v2',
    platforms: Object.fromEntries(
      platforms.map((p) => {
        const assets = expectedAssets('{tag}', p)
        return [
          p,
          [
            assets.find((n) => /(?:\.dmg|-Setup\.exe|-Setup\.tar\.gz)$/.test(n)) ?? '',
            assets.find((n) => n.endsWith('.tar.zst')) ?? '',
          ],
        ]
      })
    ),
    commandArtifacts: {
      cli: {
        platforms: Object.fromEntries(platforms.map((p) => [p, 'adea-cli-{tag}-' + p + '.tar.gz'])),
      },
    },
  }
  const voice: VoiceLock = {
    helpers: Object.fromEntries(
      ['adea-voice-helper', 'adea-transcribe-helper'].map((h) => [
        h,
        { 'macos-arm64': testVoicePin('macos-arm64'), 'macos-x64': testVoicePin('macos-x64') },
      ])
    ),
  }
  expect(() => assertReleasePlan(cfg, voice, '1.2.3', 'v1.2.3')).not.toThrow()
  expect(() => assertReleasePlan(cfg, voice, '1.2.4', 'v1.2.3')).toThrow('version differ')
  expect(() => assertReleasePlan({ ...cfg, platforms: {} }, voice, '1.2.3', 'v1.2.3')).toThrow(
    'release platforms'
  )
  expect(() =>
    assertReleasePlan({ ...cfg, dailyReleaseProfile: 'desktop-v1' }, voice, '1.2.3', 'v1.2.3')
  ).toThrow('download policy')
  delete voice.helpers['adea-voice-helper']['macos-x64']
  expect(() => assertReleasePlan(cfg, voice, '1.2.3', 'v1.2.3')).toThrow('macos-x64')
})

test('seal matches the exact stage and runner, and rejects an unexpected file or symlink', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'adea-hosted-test.'))
  const names = expectedAssets(env.RELEASE_TAG, env.DESKTOP_PLATFORM)
  const host = { platform: 'linux', arch: 'arm64' }
  try {
    await expect(seal(dir, env, host)).rejects.toThrow('Incomplete')
    for (const name of names) await writeFile(join(dir, name), name)
    await expect(seal(dir, env, { ...host, arch: 'x64' })).rejects.toThrow('natively')
    await writeFile(join(dir, 'extra'), 'extra')
    await expect(seal(dir, env, host)).rejects.toThrow('unexpected')
    await rm(join(dir, 'extra'))
    await rm(join(dir, names[0]))
    await symlink(names[1], join(dir, names[0]))
    await expect(seal(dir, env, host)).rejects.toThrow('Invalid release artifact')
    await rm(join(dir, names[0]))
    await writeFile(join(dir, names[0]), names[0])
    await seal(dir, env, host)
    const receipt: { assets: SealedAsset[] } = JSON.parse(
      await readFile(join(dir, 'desktop-build.json'), 'utf8')
    )
    expect(receipt).toMatchObject({
      schema: 'adea/hosted-desktop-build/v1',
      app: 'adea',
      sourceSha: source,
      githubRunId: '9',
      githubRunAttempt: '1',
      releaseAuthorized: false,
      platform: 'linux-arm64',
    })
    expect(receipt.assets.map((a) => a.name)).toEqual(names)
    expect(receipt.assets.every((a) => a.size > 0 && /^[0-9a-f]{64}$/.test(a.sha256))).toBe(true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('immediate Stable is exclusively a protected manual action with an exact job input', async () => {
  const ci = Bun.YAML.parse(
    await readFile(new URL('../../.gitlab-ci.yml', import.meta.url), 'utf8')
  ) as Record<
    string,
    {
      extends?: string
      rules: { if?: string; when: string }[]
      script: unknown[]
      inputs?: { release_tag: { default: string; regex: string } }
      resource_group?: string
    }
  >
  const regular = ci['desktop-github-stable']!
  const manual = ci['desktop-github-stable-manual']!
  expect(manual.extends).toBe('desktop-github-stable')
  expect(regular.resource_group).toBe('adea-desktop-release')
  expect(manual.rules).toEqual([regular.rules[0], regular.rules[2], regular.rules[3]])
  expect(manual.rules.map((rule) => rule.when)).toEqual(['never', 'manual', 'never'])
  expect(manual.inputs?.release_tag.default).toBe('')
  const pattern = new RegExp(manual.inputs!.release_tag.regex)
  expect(pattern.test('v0.173.3')).toBe(true)
  for (const invalid of ['latest', 'v0.173.3-rc', 'v1.2.3; false', "v1.2.3'"])
    expect(pattern.test(invalid)).toBe(false)
  expect(JSON.stringify(regular.script)).not.toContain('--manual-tag')
  expect(manual.script.join('\n')).toContain("tag='${{ job.inputs.release_tag }}'")
  expect(manual.script.join('\n')).toContain('--manual-tag "$tag"')
  expect(manual.script[0]).toEqual(regular.script[0])
  expect(manual.script.at(-1)).toEqual(regular.script.at(-1))
})

test('manual promotion pins the complete generated hosted policy at the job commit', async () => {
  const { githubReleaseConfig } =
    await import('../../apps/desktop/scripts/github-release-config.ts')
  const legacy = await Bun.file(
    new URL('../../apps/desktop/release-config.json', import.meta.url)
  ).json()
  const receipt = await Bun.file(new URL('./manual-stable-config.json', import.meta.url)).json()
  const hosted = githubReleaseConfig(legacy)
  expect(receipt.sha256).toBe(
    new Bun.CryptoHasher('sha256').update(JSON.stringify(hosted)).digest('hex')
  )
})
