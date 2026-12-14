// A scripted model provider for tests that run the real Pi host: the host's own fetch answers
// OpenAI's model list and one streamed response, and refuses every other non-loopback request. A
// prompt that says "ask me" makes the first response an ask_user call; one that says "delegate"
// makes it a delegate_child call whose objective is CHILD_OBJECTIVE, and the child's own turn (whose
// prompt is that objective) concludes with CHILD_CONCLUSION; any other prompt is answered with a
// fixed sentence. Nothing here is a real endpoint or credential.
export const CHILD_OBJECTIVE = 'Summarise the Culebra ferry timetable'
export const CHILD_CONCLUSION = 'Local child conclusion: ferries run twice a day.'
// Why the lead delegates (pi-host 9.2.2 and later require one): an independent check of a result.
export const CHILD_JUSTIFICATION = {
  schemaVersion: 'delegation-justification/v1',
  reason: 'verification',
  evidence: {
    target: { kind: 'artifact', ref: 'art_01JVERYFYTARGET0000000000A' },
    criteria: 'Independently confirm the ferry timetable summary.',
  },
}
export const LEAD_ANSWER = 'Local durable answer from the device Pi host.'

/** Runs before the host: answers OpenAI's model list and one streamed response, nothing else. */
export function fakeModelProviderSource(apiKey: string): string {
  return `
const real = globalThis.fetch
globalThis.fetch = async (url, options) => {
  const request = new Request(url, options)
  const { origin, pathname } = new URL(request.url)
  if (origin === 'https://api.openai.com' && pathname === '/v1/models') {
    if (request.headers.get('authorization') !== 'Bearer ${apiKey}') return new Response(null, { status: 401 })
    return Response.json({ object: 'list', data: ['gpt-5', 'gpt-5-mini'].map((id) => ({ id, object: 'model' })) })
  }
  if (origin === 'https://api.openai.com' && pathname === '/v1/responses') {
    const body = await request.json()
    // The Responses request can include system messages before the user's prompt.
    const userMessages = Array.isArray(body.input) ? body.input.filter(item => item.role === 'user') : []
    const latestText = userMessages.findLast(item =>
      Array.isArray(item.content) && item.content.some(part => typeof part.text === 'string')
    )
    const prompt = latestText?.content?.find(part => typeof part.text === 'string')?.text ?? ''
    globalThis.__sends ??= new Map()
    const sends = (globalThis.__sends.get(prompt) ?? 0) + 1
    globalThis.__sends.set(prompt, sends)
    const child = prompt === ${JSON.stringify(CHILD_OBJECTIVE)}
    // A request that carries a tool's result after the prompt is answered, also by a host started
    // after the call (an earlier turn's results in the same session do not count).
    const latestIndex = Array.isArray(body.input) ? body.input.lastIndexOf(latestText) : -1
    const resumed = latestIndex >= 0 && body.input.slice(latestIndex + 1).some(item => item.type === 'function_call_output')
    const call = child || sends > 1 || resumed ? undefined
      : /delegate/.test(prompt) ? { name: 'delegate_child', arguments: { objective: ${JSON.stringify(CHILD_OBJECTIVE)}, justification: ${JSON.stringify(CHILD_JUSTIFICATION)} } }
      : /ask me/.test(prompt)
      ? { name: 'ask_user', arguments: { questions: [{ id: 'island', prompt: 'Which island?', options: [{ id: 'culebra', label: 'Culebra' }, { id: 'vieques', label: 'Vieques' }] }] } }
      : undefined
    const text = child ? ${JSON.stringify(CHILD_CONCLUSION)} + '\\n' : ${JSON.stringify(LEAD_ANSWER)} + '\\n'
    const item = call
      ? { type: 'function_call', id: 'fc_live', status: 'completed', name: call.name, call_id: 'call_live', arguments: JSON.stringify(call.arguments) }
      : { type: 'message', id: 'msg_live', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }
    const events = [
      { type: 'response.created', response: { id: 'resp_live', status: 'in_progress' } },
      { type: 'response.output_item.added', output_index: 0, item: call ? { ...item, arguments: '' } : { ...item, content: [] } },
      ...(call
        ? [
            { type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: item.arguments },
            { type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: item.arguments },
          ]
        : [{ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: text }]),
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp_live', status: 'completed', output: [item], usage: { input_tokens: 5, output_tokens: 3, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } },
    ]
    return new Response(events.map((event) => 'event: ' + event.type + '\\ndata: ' + JSON.stringify(event) + '\\n\\n').join(''), { headers: { 'content-type': 'text/event-stream' } })
  }
  if (/^https?:\\/\\/(127\\.0\\.0\\.1|localhost)/.test(request.url)) return real(url, options)
  throw new Error('LIVE_TEST_UNEXPECTED_EGRESS:' + origin + pathname)
}
`
}
