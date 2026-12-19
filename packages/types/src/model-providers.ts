// The providers Settings › Providers offers, so nobody types a provider name, URL or reference.
//
// API key: the pi-ai 1.1.0 built-ins the machine's Pi host runs with one pasted key (control-plane
// `PI_API_KEY_PROVIDERS`, pi-durable-adapter/src/registry.ts). Ids and names are pi-ai's own;
// providers that need a region, resource or account id (Bedrock, Azure, Vertex, Cloudflare) are
// left out. Sign in: the harnesses whose own CLI sign-in Adea runs for the user, the way OpenCode
// runs `claude auth login` for Claude.
//
// Keep the API-key ids equal to the host's set: the shell refuses any other id before a key leaves
// the window.

export type ApiKeyProvider = Readonly<{
  id: string
  name: string
  /** Shown first, in this order. */
  popular?: number
  /** Where to create a key; opened from the dialog. */
  keyUrl?: string
  /** The model a new workspace lead starts on when this is its first provider. */
  recommendedModel?: string
}>

export const API_KEY_PROVIDERS: readonly ApiKeyProvider[] = Object.freeze([
  {
    id: 'openai',
    name: 'OpenAI',
    popular: 1,
    keyUrl: 'https://platform.openai.com/api-keys',
    recommendedModel: 'gpt-5.5',
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    popular: 2,
    keyUrl: 'https://console.anthropic.com/settings/keys',
    recommendedModel: 'claude-sonnet-5-5',
  },
  {
    id: 'google',
    name: 'Google Gemini',
    popular: 3,
    keyUrl: 'https://aistudio.google.com/apikey',
    recommendedModel: 'gemini-2.5-pro',
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    popular: 4,
    keyUrl: 'https://openrouter.ai/settings/keys',
    recommendedModel: '~anthropic/claude-sonnet-latest',
  },
  {
    id: 'xai',
    name: 'xAI',
    popular: 5,
    keyUrl: 'https://console.x.ai',
    recommendedModel: 'grok-4.7',
  },
  {
    id: 'groq',
    name: 'Groq',
    popular: 6,
    keyUrl: 'https://console.groq.com/keys',
    recommendedModel: 'openai/gpt-oss-120b',
  },
  {
    id: 'mistral',
    name: 'Mistral',
    popular: 7,
    keyUrl: 'https://console.mistral.ai/api-keys',
    recommendedModel: 'mistral-large-latest',
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    popular: 8,
    keyUrl: 'https://platform.deepseek.com/api_keys',
    recommendedModel: 'deepseek-v4-pro',
  },
  { id: 'ant-ling', name: 'Ant Ling' },
  { id: 'baseten', name: 'Baseten' },
  { id: 'cerebras', name: 'Cerebras', recommendedModel: 'gpt-oss-120b' },
  { id: 'fireworks', name: 'Fireworks' },
  { id: 'huggingface', name: 'Hugging Face' },
  { id: 'kimi-coding', name: 'Kimi For Coding', recommendedModel: 'k3' },
  { id: 'meta', name: 'Meta' },
  { id: 'minimax', name: 'MiniMax', recommendedModel: 'MiniMax-M3' },
  { id: 'minimax-cn', name: 'MiniMax CN' },
  { id: 'moonshotai', name: 'Moonshot AI', recommendedModel: 'kimi-k3' },
  { id: 'moonshotai-cn', name: 'Moonshot AI CN' },
  { id: 'nvidia', name: 'NVIDIA' },
  { id: 'opencode', name: 'OpenCode Zen' },
  { id: 'opencode-go', name: 'OpenCode Go' },
  { id: 'qwen-token-plan', name: 'Qwen Token Plan' },
  { id: 'qwen-token-plan-cn', name: 'Qwen Token Plan CN' },
  { id: 'qwen-token-plan-individual', name: 'Qwen Token Plan Individual' },
  { id: 'together', name: 'Together', recommendedModel: 'zai-org/GLM-5.3' },
  { id: 'vercel-ai-gateway', name: 'Vercel AI Gateway' },
  { id: 'xiaomi', name: 'Xiaomi' },
  { id: 'xiaomi-token-plan-ams', name: 'Xiaomi Token Plan AMS' },
  { id: 'xiaomi-token-plan-cn', name: 'Xiaomi Token Plan CN' },
  { id: 'xiaomi-token-plan-sgp', name: 'Xiaomi Token Plan SGP' },
  { id: 'zai', name: 'Z.AI', recommendedModel: 'glm-5.3' },
  { id: 'zai-coding-cn', name: 'Z.AI Coding CN' },
] satisfies ApiKeyProvider[])

/** Provider ids a pasted key may be added for. */
export const API_KEY_PROVIDER_IDS: ReadonlySet<string> = new Set(
  API_KEY_PROVIDERS.map((provider) => provider.id)
)

export function apiKeyProvider(id: string): ApiKeyProvider | undefined {
  return API_KEY_PROVIDERS.find((provider) => provider.id === id)
}

/** A provider id as people read it; an id outside the catalog reads as itself. */
export function providerName(id: string): string {
  return apiKeyProvider(id)?.name ?? id
}

/** Popular providers first, in their order, then the rest by name. */
export function apiKeyProvidersInOrder(): readonly ApiKeyProvider[] {
  return API_KEY_PROVIDERS.toSorted((left, right) => {
    if (left.popular !== undefined || right.popular !== undefined)
      return (left.popular ?? Number.MAX_SAFE_INTEGER) - (right.popular ?? Number.MAX_SAFE_INTEGER)
    return left.name.localeCompare(right.name, 'en')
  })
}

/**
 * Harness sign-ins Adea runs for the user: each harness's own CLI login. A provider is the
 * company the subscription is with, so the row is named for it; the harness is how it signs in.
 */
export type SignInProvider = Readonly<{
  harnessId: 'claude-code' | 'codex'
  name: string
  /** What the sign-in covers, in a few words. */
  plan: string
}>

export const SIGN_IN_PROVIDERS: readonly SignInProvider[] = Object.freeze([
  { harnessId: 'claude-code', name: 'Anthropic', plan: 'Claude Pro or Max, through Claude Code' },
  { harnessId: 'codex', name: 'OpenAI', plan: 'ChatGPT Plus or Pro, through Codex' },
] satisfies SignInProvider[])

/** A readable name for a provider's model id: `claude-opus-5-5` reads "Claude Opus 5.5". */
export function modelDisplayName(id: string): string {
  // The provider and a dated snapshot suffix say nothing a person picks by.
  const name = id.slice(id.lastIndexOf('/') + 1).replace(/-\d{8}$/, '')
  const words: string[] = []
  for (const part of name.split(/[-_\s]+/).filter(Boolean)) {
    const previous = words.at(-1)
    if (/^\d+$/.test(part) && previous !== undefined && /\d$/.test(previous))
      words[words.length - 1] = `${previous}.${part}`
    else words.push(/^\d/.test(part) ? part : part.charAt(0).toUpperCase() + part.slice(1))
  }
  return words.join(' ') || id
}
