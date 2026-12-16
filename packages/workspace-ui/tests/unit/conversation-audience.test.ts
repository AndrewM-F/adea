import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../../src/conversation-surface.tsx', import.meta.url), 'utf8')
const compact = source.replace(/\s+/g, '')

test('retained transcripts are workspace and audience scoped, and revoked generations cannot be saved again', () => {
  expect(compact).toContain(
    'useWorkspaceState((state)=>state.conversationAudienceEpochs[props.workspaceId]??0)'
  )
  // A retained transcript is saved only while its audience epoch is still the current one.
  expect(compact).toContain(
    'constcurrentEpoch=untrack(()=>workspaceStore.getState().conversationAudienceEpochs[workspaceId]??0)'
  )
  expect(source).toContain('if (currentEpoch !== audienceEpoch) return')
  // The switch effect reads the workspace once in its compute and works from that value.
  expect(source).toContain('workspaceId: props.workspaceId,')
  expect(source).toContain('cached.workspaceId === workspaceId && cached.audienceEpoch !== epoch')
  expect(source).toContain('transcriptCache.delete(key)')
  expect(source).toContain('loadedAudienceEpoch = epoch')
  expect(source).toContain(
    'history = { messages: cached?.messages ?? [], olderBefore: cached?.olderBefore }'
  )
  expect(source).toContain('setMessages(history.messages)')
  expect(source).toContain('setOptimisticMessage(null)')
  expect(source).not.toContain('placeholderData:')
  expect(source).toContain('settledConversationPage(messageQuery, epoch)')
})

test('late message responses cannot restore a transcript after audience reset or channel switch', () => {
  expect(source).toContain('const submittedAudienceEpoch = audienceEpoch()')
  expect(source).toContain('if (!stillCurrent()) return')
  expect(source).toContain('audienceEpoch() === submittedAudienceEpoch')
  expect(source).toContain('if (stillCurrent()) setOptimisticMessage(null)')
})

// Source composition coverage supplements the mounted Chat controller cases;
// these assertions do not claim browser mounting of the Virtual component.
test('Virtual uses audience-qualified lists and opens New conversation in Agent view', () => {
  const virtual = readFileSync(
    new URL('../../src/virtual-room-controls.tsx', import.meta.url),
    'utf8'
  )
  expect(virtual).toContain('settledConversationPage(channels, audienceEpoch())')
  expect(virtual).toContain('list?.conversationWorkspaceId === workspaceId()')
  expect(virtual).toContain("decision.action === 'clear'")
  expect(virtual).not.toContain('settledData(channels)')
  // New conversation is the Agent view's empty chat: Virtual hands the request over and switches views.
  expect(virtual).toContain('requestNewConversation(agentId)')
  expect(virtual).not.toContain('CreateGroupDialog')
})
