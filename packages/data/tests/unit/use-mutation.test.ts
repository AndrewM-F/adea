import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { isServer } from '@solidjs/web'
import { QueryClient, QueryObserver } from '@tanstack/solid-query'
import { createRoot, createSignal, flush } from 'solid-js'

import {
  messageMutationOptions,
  messageQueryKeys,
  readStateMutationOptions,
  readStateQueryKeys,
  useMutation,
} from '../../src'

const settle = () => new Promise<void>((done) => setTimeout(done, 5))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

if (isServer) {
  test('normal unit discovery runs the mounted mutation cases with browser-condition Solid', () => {
    const child = spawnSync(
      process.execPath,
      [
        '--conditions=browser',
        '--conditions=development',
        'test',
        '--preload',
        '@adea-ai/ui/testing/solid-transform',
        fileURLToPath(import.meta.url),
      ],
      { encoding: 'utf8', timeout: 10_000 }
    )
    const output = `${child.stdout ?? ''}${child.stderr ?? ''}`
    expect(child.status, output).toBe(0)
    expect(output).toContain('2 pass')
  }, 12_000)
} else {
  test('a read mark answered after a workspace switch stays in the workspace it was made in', async () => {
    const queries = new QueryClient()
    const other = { readState: [{ channelId: 'other-channel' }] }
    queries.setQueryData(readStateQueryKeys.detail('two'), other)
    const marks: Record<string, ReturnType<typeof deferred<unknown>>> = {}
    const client = {
      setChannelReadState: (workspaceId: string) => {
        marks[workspaceId] = deferred()
        return marks[workspaceId].promise
      },
    } as never
    const [workspaceId, setWorkspaceId] = createSignal('one')
    const mounted = createRoot((dispose) => ({
      dispose,
      mark: useMutation(
        () => readStateMutationOptions.channel(client, queries, workspaceId()),
        () => queries
      ),
    }))
    flush()
    mounted.mark.mutate({ action: 'read', channelId: 'channel' })
    await settle()
    setWorkspaceId('two')
    flush()
    marks.one!.resolve({ readState: [{ channelId: 'channel' }] })
    await settle()
    expect(queries.getQueryData<unknown>(readStateQueryKeys.detail('two'))).toEqual(other)
    expect(queries.getQueryData<unknown>(readStateQueryKeys.detail('one'))).toEqual({
      readState: [{ channelId: 'channel' }],
    })
    // The next mark is the shown workspace's.
    mounted.mark.mutate({ action: 'read', channelId: 'other-channel' })
    await settle()
    expect(Object.keys(marks)).toEqual(['one', 'two'])
    mounted.dispose()
    queries.clear()
  })

  test('a message sent before a conversation switch is read into the conversation it went to', async () => {
    const queries = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
    const queryKey = messageQueryKeys.list('w', 'first')
    queries.setQueryData(queryKey, { messages: [] })
    const unsubscribe = new QueryObserver(queries, {
      queryFn: async () => ({ messages: [{ id: 'm' }] }),
      queryKey,
    }).subscribe(() => undefined)
    const sent = deferred<unknown>()
    const [channelId, setChannelId] = createSignal('first')
    const mounted = createRoot((dispose) => ({
      dispose,
      send: useMutation(
        () =>
          messageMutationOptions.create(
            { createMessage: () => sent.promise } as never,
            queries,
            'w',
            channelId()
          ),
        () => queries
      ),
    }))
    flush()
    mounted.send.mutate({ bodyText: 'Hello', idempotencyKey: 'm' })
    await settle()
    setChannelId('second')
    flush()
    sent.resolve({ message: { channelId: 'first', id: 'm' } })
    await settle()
    expect(queries.getQueryData<unknown>(queryKey)).toEqual({ messages: [{ id: 'm' }] })
    unsubscribe()
    mounted.dispose()
    queries.clear()
  })
}
