// Windows cached tasks use a native Node launcher instead of Git's MSYS env.exe.
// Keep the same environment removals as `env -u`, and run the command without a shell.
import { spawnSync } from 'node:child_process'
import { constants } from 'node:os'
import { pathToFileURL } from 'node:url'

export function run(
  args: readonly string[],
  source: Readonly<Record<string, string | undefined>> = process.env,
  platform: string = process.platform
): number {
  const separator = args.indexOf('--')
  const names = args.slice(0, separator)
  const command = args[separator + 1]
  if (separator < 1 || !command || names.some((name) => !/^[A-Z_][A-Z0-9_]*$/.test(name))) {
    console.error('orch-clean-env: expected environment names, --, and a command')
    return 2
  }
  const env = { ...source }
  for (const key of Object.keys(env)) {
    if (names.includes(platform === 'win32' ? key.toUpperCase() : key)) delete env[key]
  }
  const result = spawnSync(command, args.slice(separator + 2), { env, stdio: 'inherit' })
  if (result.error) {
    console.error('orch-clean-env: could not start command')
    return 1
  }
  if (result.signal) return 128 + (constants.signals[result.signal] ?? 0)
  return result.status ?? 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = run(process.argv.slice(2))
