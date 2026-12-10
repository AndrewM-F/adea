// Typed boundary for the verified 0.16.5 JavaScript release-tools entry point.
declare module '@adea-ai/app-framework-release-tools' {
  type LinuxArchitecture = 'x64' | 'arm64'
  type PinnedFile = { path: string; sha256: string }

  export function buildLinuxFormats(
    input: {
      architecture: LinuxArchitecture
      privateCandidate: { appName: string; archiveName: string; archiveSize: number }
      tag: string
      sourceSha: string
      expectedSourceSha: string
      sourceDateEpoch: number
      archive: PinnedFile
      tool: PinnedFile
      runtime: PinnedFile
      policy: Readonly<Record<string, unknown>>
      output: string
    },
    host: {
      os: 'linux'
      arch: LinuxArchitecture
      inspectAppArchive: (archive: string) => Promise<void>
      run: (
        name: string,
        values: string[],
        options?: { executable?: string; env?: NodeJS.ProcessEnv }
      ) => Promise<void>
    }
  ): Promise<unknown>
}
