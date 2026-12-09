// Telemetry opt-outs for the programs Adea starts on its own (#319).
//
// Adea sends no telemetry (docs/privacy.md), and a program it starts with no one asking must not
// either: a harness's version or model probe, a harness install or update, ccusage, GitButler's
// `but`, Docker Sandboxes' `sbx`, and the GitHub and GitLab CLIs it calls for the source control
// views. Each child gets these variables on top of the environment it would otherwise get. They
// are never written to the shell's own `process.env`, so a terminal or a harness session the
// person starts keeps the person's own settings (Goose's opt-out is the exception, see `childEnv`
// in dev-runtime/discovery/families.ts).
//
// `scripts/checks/check-privacy.ts` fails when a shipped desktop file starts a child process without
// either calling `withTelemetryOptOut` or being listed there with the reason it needs none.

/** Each variable is the program's documented opt-out; none changes what the program does. */
export const TELEMETRY_OPT_OUT_ENV: Readonly<Record<string, string>> = Object.freeze({
  // The cross-tool convention (consoledonottrack.com): Bun's crash and usage reports, the GitHub
  // CLI, and many npm-installed CLIs read it.
  DO_NOT_TRACK: '1',
  // GitHub CLI 2.91 and later send usage telemetry by default; `false` is the documented opt-out.
  GH_TELEMETRY: 'false',
  // Goose sends `session_started` to us.i.posthog.com for each session when its telemetry is on.
  GOOSE_TELEMETRY_OFF: '1',
  // Claude Code: usage metrics and error reports.
  DISABLE_TELEMETRY: '1',
  DISABLE_ERROR_REPORTING: '1',
  // Docker Sandboxes (`sbx`): CLI and daemon usage telemetry is on by default.
  SBX_NO_TELEMETRY: '1',
})

/** `env` with every opt-out set; an opt-out wins over a value already in `env`. */
export function withTelemetryOptOut<T extends Readonly<Record<string, string | undefined>>>(
  env: T
): T & Record<string, string> {
  return { ...env, ...TELEMETRY_OPT_OUT_ENV }
}
