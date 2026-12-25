// A minimal `zstd` for hosts that do not have one, run through Bun's own zstd codec. GNU tar's
// `--zstd` pipes through an external `zstd`: `zstd -d` to read an archive, plain `zstd` to write one.
// This handles exactly that: stdin to stdout, compress by default, decompress with -d. Anything that
// names a file is refused, so it can never stand in for the real tool by accident.
//
// It imports nothing on purpose. tar starts a fresh process for every archive it touches, and loading
// Effect here cost about 200 ms each time, which was most of the release suites' running time.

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
async function main(args: readonly string[]): Promise<void> {
  if (args.some((arg) => !arg.startsWith('-') && arg !== '')) {
    process.stderr.write('zstd shim: only stdin to stdout is supported\n')
    process.exitCode = 2
    return
  }
  const input = new Uint8Array(await Bun.stdin.arrayBuffer())
  await Bun.write(
    Bun.stdout,
    wantsDecompression(args) ? Bun.zstdDecompressSync(input) : Bun.zstdCompressSync(input)
  )
}

if (import.meta.main) await main(process.argv.slice(2))
