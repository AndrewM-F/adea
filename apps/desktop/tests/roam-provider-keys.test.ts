// Provider keys over the Roam routes: this computer's own window only, and never the secret.
import { expect, test } from 'bun:test'

import {
  createRoamRoutes,
  type RoamKeys,
  type RoamSession,
} from '../shell/src/local-agent/roam-routes'

const SECRET = ['kept', 'on', 'this', 'computer'].join('-')
const saved = { credentialId: 'crd_1', provider: 'groq', connectorRef: 'adea-groq', secret: SECRET }

function routes(keys?: RoamKeys) {
  const calls: { op: string; input: unknown }[] = []
  const watched: string[] = []
  const session: RoamSession = {
    call: async (op, input) => {
      calls.push({ op, input })
      return { ok: { provider: 'p1' } }
    },
    watch: (op) => {
      watched.push(op)
      return () => {}
    },
  }
  const { handle } = createRoamRoutes({ session: () => session, ...(keys ? { keys } : {}) })
  let id = 0
  const ask = async (kind: string, op: string, input: unknown = {}) => {
    id += 1
    const answer = await handle('w', [kind], 'POST', { stream: 's', id: `${id}`, op, input })
    return answer.handled ? answer.body : undefined
  }
  return { ask, calls, watched }
}
const keys: RoamKeys = {
  list: () => [saved],
  secrets: () => [saved],
}

test('without the keys of this computer every provider operation is refused', async () => {
  const { ask, calls, watched } = routes()
  const refused = { error: { code: 'forbidden', reason: 'this_computer_only' } }
  for (const op of ['setKey', 'saved', 'copyKey', 'choices', 'remove', 'answerSignIn', 'later'])
    expect(await ask('call', `providers.${op}`)).toEqual(refused)
  for (const op of ['watch', 'signIn'])
    expect(await ask('watch', `providers.${op}`)).toEqual(refused)
  // An invite link is as secret as a key. Taking one back is open from anywhere.
  for (const op of ['people.invite', 'people.inviteLink'])
    expect(await ask('call', op)).toEqual(refused)
  expect(calls).toEqual([])
  expect(watched).toEqual([])
  for (const op of ['sessions.list', 'people.revokeInvite'])
    expect(await ask('call', op)).toEqual({ ok: { provider: 'p1' } })
})

test('the window sees which keys Adea has, and copies one without ever getting it', async () => {
  const { ask, calls } = routes(keys)
  const list = await ask('call', 'providers.saved')
  expect(list).toEqual({
    ok: [{ credentialId: 'crd_1', type: 'groq', connectorRef: 'adea-groq' }],
  })
  const copied = await ask('call', 'providers.copyKey', { credentialId: 'crd_1', replace: 'p0' })
  expect(copied).toEqual({ ok: { provider: 'p1' } })
  expect(calls).toEqual([
    { op: 'providers.setKey', input: { replace: 'p0', type: 'groq', key: SECRET } },
  ])
  expect(JSON.stringify([list, copied])).not.toContain(SECRET)
})

test('a key that is gone or cannot be read says nothing more', async () => {
  const gone = routes(keys)
  expect(await gone.ask('call', 'providers.copyKey', { credentialId: 'crd_2' })).toEqual({
    error: { code: 'not_found' },
  })
  expect(await gone.ask('call', 'providers.copyKey')).toEqual({ error: { code: 'not_found' } })
  expect(gone.calls).toEqual([])
  const unreadable = routes({
    ...keys,
    secrets: () => {
      throw new Error(SECRET)
    },
  })
  expect(await unreadable.ask('call', 'providers.copyKey', { credentialId: 'crd_1' })).toEqual({
    error: { code: 'failed' },
  })
})
