import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { modelMaker, ProviderMark } = await import('../../src/provider-mark')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

/** Every provider Pi's catalog lists (pi-ai 1.12.0, dist/models.generated.js). */
const PI_PROVIDERS =
  `amazon-bedrock ant-ling anthropic azure azure-openai-responses baseten cerebras
  cloudflare-ai-gateway cloudflare-workers-ai deepseek fireworks github-copilot google google-ai-ultra
  google-vertex groq huggingface kimi-coding meta minimax minimax-cn mistral moonshotai moonshotai-cn
  nvidia openai openai-codex opencode opencode-go openrouter qwen-token-plan qwen-token-plan-cn
  qwen-token-plan-individual qwen-token-plan-individual-cn radius together typesafe
  vercel-ai-gateway xai xiaomi xiaomi-token-plan-ams xiaomi-token-plan-cn xiaomi-token-plan-sgp zai
  zai-coding-cn`.split(/\s+/)

const drawn = (id: string) => {
  const host = document.createElement('div')
  const dispose = render(() => <ProviderMark providerId={id} />, host)
  const mark = host.querySelector(`[data-provider-mark="${id}"]`)!
  const picture = mark.matches('svg') || mark.querySelector('svg, img') !== null
  const path = mark.querySelector('path')?.getAttribute('d')
  dispose()
  return { picture, path }
}

test('every provider of Pi Roam has its company’s icon, never a letter', () => {
  expect(PI_PROVIDERS.filter((id) => !drawn(id).picture)).toEqual([])
})

test('ChatGPT’s sign-in shows the OpenAI icon', () => {
  expect(drawn('openai-codex').path).toBe(drawn('openai').path)
})

test('a provider someone added by hand shows its initial', () => {
  expect(drawn('my-server').picture).toBe(false)
})

test('a model says whose it is, for a list that names who pays', () => {
  expect(
    ['claude-sonnet-4-5', 'gpt-5.5', 'x-ai/grok-4', 'glm-5', 'my-model'].map(modelMaker)
  ).toEqual(['anthropic', 'openai', 'xai', 'zai', undefined])
})
