// The runner never uploads plaintext staging files. Only the exact admitted public recipient
// can be used, and both transport tools are digest-pinned before they execute.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdtemp, open, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  expectedAssets,
  readDispatch,
  verifyGitlabAdmission,
  verifyGitlabTag,
} from './hosted-desktop-evidence.ts'

// Hosted control from Test Suite !1101, commit f58251afb36bfb4f0a1919dbecd2f59ecd53ada8.
// The hosted control carries no preview time window (the route marker and bindings are unchanged).
// hosted_desktop_release.py also accepts the .tar.gz command-line archive on Windows (Test Suite fix(hosted)).
// Envelope and age pins are unchanged from !1093.
const vendor = fileURLToPath(new URL('./vendor/hosted-desktop/', import.meta.url))
const envelope = 'hosted_release_envelope.py'
const pins = 'hosted-release-age.json'
const sourcePins = {
  [envelope]: '51c79a8a639c2c4bc0251e74bafcb2fdfb250c00a7c69dfeeffdd3bbb4d05fcd',
  'hosted_desktop_release.py': '024dc806bbce65d26a63803073649cf2916fc658dd853abf57e38326bb735fd1',
  [pins]: 'a14354df43a877b160ddd759d9c8085ffc812d35abcbb4133475d8caab05343e',
}

function requireCondition(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message)
}

export async function verifyVendored(): Promise<void> {
  for (const [name, sha256] of Object.entries(sourcePins)) {
    const bytes = await readFile(join(vendor, name))
    requireCondition(
      createHash('sha256').update(bytes).digest('hex') === sha256,
      'Reviewed hosted transport bytes differ from the exact Suite source'
    )
  }
}

export async function assertCiphertextOutput(
  directory: string,
  assets: readonly string[]
): Promise<void> {
  const names = [...assets, 'desktop-build.json'].map((name) => name + '.age').toSorted()
  requireCondition(
    (await readdir(directory)).toSorted().join('\n') === names.join('\n'),
    'Ciphertext directory contains an unexpected file set'
  )
  for (const name of names) {
    const stat = await lstat(join(directory, name))
    requireCondition(stat.isFile() && stat.nlink === 1 && stat.size > 0, 'Invalid ciphertext file')
    const file = await open(join(directory, name), 'r')
    try {
      const header = Buffer.from('age-encryption.org/v1\n')
      const bytes = Buffer.alloc(header.length)
      const { bytesRead } = await file.read(bytes)
      requireCondition(
        bytesRead === header.length && bytes.equals(header),
        'Candidate file is not an age envelope'
      )
    } finally {
      await file.close()
    }
  }
}

async function main(env: NodeJS.ProcessEnv): Promise<void> {
  await verifyVendored()
  const identity = readDispatch(env)
  await verifyGitlabTag(identity)
  const { artifactRecipient: recipient } = await verifyGitlabAdmission(identity)
  const work = await mkdtemp(join(tmpdir(), 'adea-pinned-desktop-transport-'))
  try {
    const python = process.platform === 'win32' ? 'python' : 'python3'
    const tool = join(vendor, envelope)
    const ageDir = join(work, 'age')
    const install = spawnSync(
      python,
      ['-B', tool, 'install-age', '--pins', join(vendor, pins), '--destination', ageDir],
      { stdio: ['ignore', 'inherit', 'inherit'] }
    )
    requireCondition(install.status === 0, 'Cannot install the reviewed native age binary')
    const age = join(ageDir, process.platform === 'win32' ? 'age.exe' : 'age')
    const source = resolve('desktop-hosted-output')
    const destination = resolve('desktop-hosted-ciphertext')
    const result = spawnSync(
      python,
      [
        '-B',
        tool,
        'seal',
        '--age',
        age,
        '--recipient',
        recipient,
        '--source',
        source,
        '--destination',
        destination,
      ],
      { stdio: ['ignore', 'inherit', 'inherit'] }
    )
    requireCondition(result.status === 0, 'Admitted encryption of the candidate did not complete')
    await assertCiphertextOutput(destination, expectedAssets(identity.tag, env.DESKTOP_PLATFORM))
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

if (import.meta.main) await main(process.env)
