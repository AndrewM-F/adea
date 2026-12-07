// Test-only synthetic executable chain; never loads a native library or app.
import type { ChildProcess } from 'node:child_process'
import { readInheritedNativeLease } from './installed-app-native-descriptors'
import { realNativeTools } from './installed-app-native-run'

const binding = readInheritedNativeLease(process.env)
if (!binding) throw new Error('missing inherited lease')
const child = realNativeTools.startChild(process.argv[2]!, {
  cwd: process.cwd(),
  env: { ...process.env, ...binding.environment },
  descriptors: binding.descriptors,
}) as unknown as ChildProcess
child.stdout?.on('data', (chunk) => process.stdout.write(chunk))
child.stderr?.on('data', (chunk) => process.stderr.write(chunk))
await new Promise<void>((resolve, reject) => {
  child.on('error', reject)
  child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`child exit ${code}`))))
})
