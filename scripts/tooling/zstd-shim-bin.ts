// A minimal `zstd` for hosts that do not have one, run through Bun's own zstd codec. GNU tar's
// `--zstd` pipes through an external `zstd`: `zstd -d` to read an archive, plain `zstd` to write one.
// This handles exactly that: stdin to stdout, compress by default, decompress with -d. Anything that
// names a file is refused, so it can never stand in for the real tool by accident.
import { Effect } from 'effect'
import { hostNative, hostSync, runHostMain } from './host-effect.ts'

/** Whether the arguments ask for decompression, the way `zstd` reads its flags. */
export function wantsDecompression(args: readonly string[]): boolean {
  return args.some(
    (arg) =>
      arg === '--decompress' ||
      arg === '--uncompress' ||
      (/^-[A-Za-z]+$/.test(arg) && /[dD]/.test(arg))
  )
}

/** Stdin to stdout through Bun's codec; a file argument is refused with exit status 2. */
export const zstdShimEffect = (args: readonly string[]) =>
  Effect.gen(function* () {
    const files = args.filter((arg) => !arg.startsWith('-') && arg !== '')
    if (files.length > 0) {
      yield* hostSync(() => process.stderr.write('zstd shim: only stdin to stdout is supported\n'))
      process.exitCode = 2
      return
    }
    const input = new Uint8Array(yield* hostNative(() => Bun.stdin.arrayBuffer()))
    const output = yield* hostSync(() =>
      wantsDecompression(args) ? Bun.zstdDecompressSync(input) : Bun.zstdCompressSync(input)
    )
    yield* hostNative(() => Bun.write(Bun.stdout, output))
  })

if (import.meta.main) await runHostMain(zstdShimEffect(process.argv.slice(2)))
