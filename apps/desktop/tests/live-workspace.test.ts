import { test } from 'bun:test'
import assert from 'node:assert/strict'
const { createLiveWorkspaceLifecycle: create } = await import('../scripts/live-workspace.mjs')
function fixture(overrides = {}) {
  const events = []
  let callbacks
  const lifecycle = create({
    followWorkspace: (o) => {
      callbacks = o
      events.push('follow')
      return () => events.push('stop-follow')
    },
    restartExitCode: 75,
    checkout: '/fixture',
    run: () => {
      events.push('command')
      return { status: 0, output: '' }
    },
    stopChildren: async () => events.push('stop-children'),
    install: () => {
      events.push('install')
      return 0
    },
    exit: (c) => events.push(['exit', c]),
    notify: (b) => events.push(['notify', b]),
    log: () => {},
    ...overrides,
  })
  return {
    lifecycle,
    events,
    get callbacks() {
      return callbacks
    },
  }
}
test('starts once and forwards checkout/notifications', () => {
  const f = fixture()
  f.lifecycle.start()
  f.lifecycle.start()
  assert.equal(f.callbacks.checkout, '/fixture')
  f.callbacks.onSetAside(['branch'])
  assert.deepEqual(f.events, ['follow', ['notify', ['branch']]])
})
test('dependency changes coalesce and drain before install then exit75', async () => {
  let release
  const f = fixture({ stopChildren: () => new Promise((r) => (release = r)) })
  f.lifecycle.start()
  f.callbacks.onDependenciesChanged()
  f.callbacks.onDependenciesChanged()
  const p = f.lifecycle.shutdown(0)
  await Promise.resolve()
  assert.deepEqual(f.events, ['follow', 'stop-follow'])
  release()
  await p
  assert.deepEqual(f.events, ['follow', 'stop-follow', 'install', ['exit', 75]])
})
test('ordinary shutdown never installs; blocks late follower callbacks', async () => {
  const f = fixture()
  f.lifecycle.start()
  const p = f.lifecycle.shutdown(0)
  f.callbacks.onDependenciesChanged()
  f.callbacks.onSetAside(['late'])
  await p
  assert.deepEqual(f.events, ['follow', 'stop-follow', 'stop-children', ['exit', 0]])
})
test('failed install exits1, not restart75', async () => {
  const f = fixture({ install: () => null })
  f.lifecycle.start()
  f.callbacks.onDependenciesChanged()
  await f.lifecycle.shutdown(0)
  assert.deepEqual(f.events.at(-1), ['exit', 1])
})
test('throwing install exits1', async () => {
  const f = fixture({
    install: () => {
      throw Error('failure')
    },
  })
  f.lifecycle.start()
  f.callbacks.onDependenciesChanged()
  await f.lifecycle.shutdown(0)
  assert.deepEqual(f.events.at(-1), ['exit', 1])
})
test('shutdown before readiness does not start follower', async () => {
  const f = fixture()
  await f.lifecycle.shutdown(2)
  f.lifecycle.start()
  assert.equal(f.callbacks, undefined)
  assert.deepEqual(f.events, ['stop-children', ['exit', 2]])
})
test('old framework API is rejected', () => {
  assert.throws(() => fixture({ followWorkspace: undefined }), /requires app-framework/)
})

test('armed initial tick cannot execute commands after shutdown', async () => {
  const f = fixture()
  f.lifecycle.start()
  await f.lifecycle.shutdown(0)
  assert.equal(f.callbacks.run('but', ['pull'], '/fixture').status, 1)
  assert.ok(!f.events.includes('command'))
})
test('async shutdown failure is contained, never restarts', async () => {
  const f = fixture({
    stopChildren: async () => {
      throw Error('failure')
    },
  })
  f.lifecycle.start()
  f.callbacks.onDependenciesChanged()
  await f.lifecycle.shutdown(0)
  assert.deepEqual(f.events.at(-1), ['exit', 1])
  assert.ok(!f.events.includes('install'))
})
const { drainProcessGroup } = await import('../scripts/live-workspace.mjs')
const missing = () => Object.assign(new Error('gone'), { code: 'ESRCH' })
test('early leader exit does not release surviving descendant; waits for group after KILL', async () => {
  let time = 0,
    alive = true
  const signals = []
  await drainProcessGroup(42, {
    graceMs: 50,
    killWaitMs: 50,
    now: () => time,
    sleep: async (ms) => {
      time += ms
      if (time >= 75) alive = false
    },
    kill: (pid, signal) => {
      assert.equal(pid, -42)
      signals.push(signal)
      if (!alive) throw missing()
    },
  })
  assert.ok(signals.includes('SIGKILL'))
  assert.equal(time, 75)
})
test('unreaped group fails boundedly instead of allowing install', async () => {
  let time = 0
  await assert.rejects(
    drainProcessGroup(42, {
      graceMs: 25,
      killWaitMs: 25,
      now: () => time,
      sleep: async (ms) => {
        time += ms
      },
      kill: () => {},
    }),
    /did not terminate/
  )
  assert.equal(time, 50)
})
test('absent group completes; EPERM and invalid pid fail closed', async () => {
  await drainProcessGroup(42, {
    kill: () => {
      throw missing()
    },
  })
  await assert.rejects(
    drainProcessGroup(42, {
      kill: () => {
        throw Object.assign(Error('denied'), { code: 'EPERM' })
      },
    }),
    /denied/
  )
  await assert.rejects(drainProcessGroup(undefined), /Missing/)
})
const { createGroupDrainer, restartLiveShell } = await import('../scripts/live-workspace.mjs')
test('restart waits for surviving group despite exited leader; removes before replacement', async () => {
  const group = { pid: 42, exitCode: 0 }
  const groups = new Set([group])
  let release
  const drain = createGroupDrainer(
    groups,
    () =>
      new Promise((resolve) => {
        release = resolve
      })
  )
  const events = []
  const restart = restartLiveShell(group, {
    drain,
    isStopping: () => false,
    start: () => {
      assert.equal(groups.size, 0)
      events.push('replacement')
    },
    setRestarting: (value) => events.push(value),
    fail: () => assert.fail('unexpected failure'),
  })
  await Promise.resolve()
  assert.deepEqual(events, [true])
  release()
  await restart
  assert.deepEqual(events, [true, 'replacement', false])
})
test('shutdown during restart shares drain and prevents replacement', async () => {
  const group = { pid: 42 }
  const groups = new Set([group])
  let release,
    stopping = false,
    calls = 0
  const drain = createGroupDrainer(groups, () => {
    calls++
    return new Promise((resolve) => {
      release = resolve
    })
  })
  const restart = restartLiveShell(group, {
    drain,
    isStopping: () => stopping,
    start: () => assert.fail('replacement after shutdown'),
    setRestarting: () => {},
    fail: () => {},
  })
  await Promise.resolve()
  stopping = true
  const shutdown = Promise.all([...groups].map(drain))
  release()
  await Promise.all([restart, shutdown])
  assert.equal(calls, 1)
  assert.equal(groups.size, 0)
})
test('restart cleanup errors fail closed and never launch', async () => {
  let failed = false
  const group = { pid: 42 }
  const drain = createGroupDrainer(new Set([group]), async () => {
    throw Error('denied')
  })
  await restartLiveShell(group, {
    drain,
    isStopping: () => false,
    start: () => assert.fail('replacement after failed drain'),
    setRestarting: () => {},
    fail: () => {
      failed = true
    },
  })
  assert.equal(failed, true)
})
test('new child reusing a numeric pid receives its own drain', async () => {
  const first = { pid: 42 },
    second = { pid: 42 }
  const groups = new Set([first, second])
  let calls = 0
  const drain = createGroupDrainer(groups, async () => {
    calls++
  })
  await drain(first)
  await drain(second)
  assert.equal(calls, 2)
})
test('retired child from a captured snapshot never signals a reused group id', async () => {
  const retired = { pid: 42 }
  const groups = new Set([retired])
  let calls = 0
  const drain = createGroupDrainer(groups, async () => {
    calls++
  })
  groups.delete(retired)
  const first = drain(retired)
  assert.equal(drain(retired), first)
  await first
  assert.equal(calls, 0)
})
