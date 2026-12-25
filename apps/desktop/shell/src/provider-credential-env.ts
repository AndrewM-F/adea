// The environment variables that make a harness's CLI sign in, or bill, as somebody other than the
// account in its config home. A run under a picked provider account (provider-profiles.ts) gets none
// of them, wherever they came from: the app's environment or the person's shell start-up files. A
// run on the machine's own sign-in keeps the person's environment as it is.
//
// Only credentials and the switches that select them are listed; an endpoint or a proxy setting is
// the person's network, not an account. Sources, December 2026:
// - Claude Code: code.claude.com/docs/en/authentication ("Authentication precedence": each of these
//   ranks above a `/login`) and /env-vars. `CLAUDE_CODE_OAUTH_REFRESH_TOKEN` makes
//   `claude auth login` sign in with that token instead of opening the browser.
// - Codex: codex-rs/login/src/auth/manager.rs.
// - Gemini CLI: docs/get-started/authentication and packages/core/src/code_assist/oauth2.ts, which
//   falls back to `GOOGLE_APPLICATION_CREDENTIALS` when the home's own sign-in no longer works.
const CREDENTIAL_ENV: Readonly<Record<string, readonly string[]>> = {
  'claude-code': [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_FEDERATION_RULE_ID',
    'ANTHROPIC_PROFILE',
    'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CODE_USE_ANTHROPIC_AWS',
    'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_FOUNDRY',
    'CLAUDE_CODE_USE_MANTLE',
    'CLAUDE_CODE_USE_VERTEX',
  ],
  codex: ['CODEX_ACCESS_TOKEN', 'CODEX_API_KEY', 'OPENAI_API_KEY'],
  gemini: [
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'GOOGLE_CLOUD_ACCESS_TOKEN',
    'GOOGLE_GENAI_USE_GCA',
    'GOOGLE_GENAI_USE_VERTEXAI',
  ],
}

/** The variables a run of `family` under a picked account must not see. */
export function accountCredentialEnv(family: string | undefined): readonly string[] {
  return (family !== undefined ? CREDENTIAL_ENV[family] : undefined) ?? []
}

/** `env` without `names`, whatever their case (Windows ignores it). */
export function withoutEnv<T>(
  env: Readonly<Record<string, T>>,
  names: readonly string[]
): Record<string, T> {
  const left = new Set(names.map((name) => name.toUpperCase()))
  return Object.fromEntries(Object.entries(env).filter(([key]) => !left.has(key.toUpperCase())))
}
