import { expect, test } from 'bun:test'

import { createRetainedCommands } from '../../src/retained-command'

const failing = (error: unknown) => async () => {
  throw error
}
const answering = async (command: string) => command

function commands() {
  let made = 0
  return createRetainedCommands((prefix) => `${prefix}:${(made += 1)}`)
}

test('trying again after a lost answer sends the same command, and the next one a new one', async () => {
  const run = commands()
  const sent: string[] = []
  await expect(
    run('create', { title: 'Report' }, async (command) => {
      sent.push(command)
      throw new TypeError('Failed to fetch')
    })
  ).rejects.toThrow('Failed to fetch')
  await expect(
    run('create', { title: 'Report' }, failing(Object.assign(new Error(), { status: 502 })))
  ).rejects.toThrow()
  expect(await run('create', { title: 'Report' }, answering)).toBe(sent[0]!)
  expect(await run('create', { title: 'Report' }, answering)).toBe('create:2')
})

test('other words are a command of their own, and a refused step does not start over', async () => {
  const run = commands()
  await expect(run('create', { title: 'A' }, failing(new TypeError()))).rejects.toThrow()
  expect(await run('create', { title: 'B' }, answering)).toBe('create:2')
  await expect(
    run('create', { title: 'A' }, failing(Object.assign(new Error(), { status: 409 })))
  ).rejects.toThrow()
  expect(await run('create', { title: 'A' }, answering)).toBe('create:1')
})
