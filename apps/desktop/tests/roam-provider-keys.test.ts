// Provider keys over the Roam routes: this computer's own window only.
import { expect, test } from 'bun:test'

import { createRoamRoutes, type RoamSession } from '../shell/src/local-agent/roam-routes'

function routes(here?: boolean) {
  const calls: string[] = []
  const watched: string[] = []
  const session: RoamSession = {
    call: async (op) => {
      calls.push(op)
      return { ok: null }
    },
    watch: (op) => {
      watched.push(op)
      return () => {}
    },
  }
  const { handle } = createRoamRoutes({ session: () => session, ...(here ? { here } : {}) })
  let id = 0
  const ask = async (kind: string, op: string) => {
    id += 1
    const answer = await handle('w', [kind], 'POST', { stream: 's', id: `${id}`, op, input: {} })
    return answer.handled ? answer.body : undefined
  }
  return { ask, calls, watched }
}

test('another device is refused every provider operation', async () => {
  const { ask, calls, watched } = routes()
  const refused = { error: { code: 'forbidden', reason: 'this_computer_only' } }
  for (const op of ['setKey', 'choices', 'remove', 'answerSignIn', 'later'])
    expect(await ask('call', `providers.${op}`)).toEqual(refused)
  for (const op of ['watch', 'signIn'])
    expect(await ask('watch', `providers.${op}`)).toEqual(refused)
  // An invite link is as secret as a key. Taking one back is open from anywhere.
  for (const op of ['people.invite', 'people.inviteLink'])
    expect(await ask('call', op)).toEqual(refused)
  expect(calls).toEqual([])
  expect(watched).toEqual([])
  for (const op of ['sessions.list', 'people.revokeInvite'])
    expect(await ask('call', op)).toEqual({ ok: null })
})

test("this computer's own window manages them", async () => {
  const { ask, calls, watched } = routes(true)
  await ask('call', 'providers.setKey')
  await ask('watch', 'providers.watch')
  expect(calls).toEqual(['providers.setKey'])
  expect(watched).toEqual(['providers.watch'])
})
