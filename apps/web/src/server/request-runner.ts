import { AsyncLocalStorage } from 'node:async_hooks'

/** What the Worker, and the runner objects themselves, call on a `RequestRunner` (`src/start/worker.ts`). */
type RequestRunnerStub = Readonly<{
  fetch(request: Request): Promise<Response>
  /** On the one object that lists them: notes a runner that serves today; answers the others. */
  registerToday(day: number, name: string): Promise<readonly string[]>
  /** How many requests this runner served on `day`. */
  servedOn(day: number): Promise<number>
}>

export type RequestRunnerNamespace = Readonly<{
  idFromName(name: string): unknown
  get(id: never, options?: { locationHint: 'enam' }): RequestRunnerStub
}>

/** The deployed version (`CF_VERSION_METADATA`); absent in local development and tests. */
export type RunnerVersion = Readonly<{ id?: string }> | undefined

/**
 * The object that serves this version's requests: one for each deployed version. An active object
 * keeps its old code for up to five minutes after a deploy, and one that never goes idle would then
 * render old asset names and hold back a fix, so a new version's Worker asks for a new object, which
 * starts on the new code. The Worker-wide `code_update_strategy` could shorten that delay instead,
 * but it would reset every `PiDeviceRelay` and drop its machine's socket at each deploy.
 *
 * Within a version there is one object, not several. Object duration is metered by the time an
 * object is awake, and one awake all day uses 11,059 of the 13,000 GB-s a day that the whole account
 * shares with `PiDeviceRelay` and `PasswordHasher`, so a second could spend it alone.
 */
export const requestRunnerName = (version: RunnerVersion): string =>
  version?.id ? `request-runner:${version.id}` : 'request-runner'

/** The object that lists the day's runners. It serves no request. */
const RUNNER_REGISTRY = 'request-runner-registry'

/** How long an isolate serves requests itself after the account's object allowance ran out. */
export const REQUEST_RUNNER_PAUSE_MS = 60_000

/**
 * How many requests a day (UTC) the runner serves before Workers serve them again themselves. Workers
 * Free includes 100,000 object requests a day for the whole account, and past them every object call
 * fails, including the machine relay's. This leaves the account's other objects about 40,000.
 */
export const REQUEST_RUNNER_DAILY_LIMIT = 60_000

/** How long a count waits before it is stored; requests in between share the write. */
export const COUNT_WRITE_MS = 5_000

/** How often a busy runner asks again how much the day's other runners served. */
const OTHERS_READ_MS = 600_000

/** The largest request body the Worker keeps a copy of, to serve the request itself if it must. */
export const KEPT_BODY_BYTES = 65_536

const DAY_MS = 86_400_000

/** On an answer past the daily limit: how long the Worker serves requests itself, in ms. */
const PAUSE_HEADER = 'x-request-runner-pause'

/** On the answer of an object that runs another version's code: it did not run the request. */
const REFUSED_HEADER = 'x-request-runner-refused'

const EVENT_STREAM = /^\/api\/v1\/workspaces\/[^/]+\/events\/?$/iu

/** The guest page, the guest routes and the owner's share routes. */
const GUEST_PATH = /\/guest(?:-|\/|$)/iu

/** The path as the router may read it, percent-encoding undone; null when it cannot be told. */
function decodedPath(pathname: string): string | null {
  let path = pathname
  for (let pass = 0; path.includes('%'); pass += 1) {
    if (pass === 3) return null
    try {
      path = decodeURIComponent(path)
    } catch {
      return null
    }
  }
  return path
}

/**
 * Whether a request is served by a runner object. Not the ones that stay open: a WebSocket upgrade
 * or the workspace event stream would keep its object, and the duration it is metered by, running
 * for as long as the client stays connected. Not the simulator's routes either, which carry large
 * bodies and little CPU, nor a preflight, which costs less than the hop. No guest link path touches
 * a Durable Object (docs/specs/guest-access-threat-model.md), so those stay in the Worker too,
 * however they are spelled: the router ignores case and percent-encoding.
 */
export function runnerServes(request: Request, pathname: string): boolean {
  const path = decodedPath(pathname)
  return (
    path !== null &&
    request.method !== 'OPTIONS' &&
    !request.headers.has('upgrade') &&
    !EVENT_STREAM.test(path) &&
    !GUEST_PATH.test(path) &&
    !/^\/api\/sim\//iu.test(path)
  )
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** The account's daily allowance for Durable Objects is spent, so further calls are refused too. */
const allowanceSpent = (error: unknown) =>
  /exceeded allowed .*(?:durable objects|free tier)/iu.test(errorText(error))

/**
 * Whether Cloudflare turned the call away before the object ran any of it: its queue is full, or
 * the day's requests are used up. A spent duration allowance is not on the list, since nothing says
 * it cannot end a request that already runs. An error of the request's own code never reaches the
 * Worker (`runInRunner` answers it), so none can be taken for one of these.
 */
const certainlyNotRun = (error: unknown) =>
  /exceeded allowed (?:volume of )?requests in durable objects/iu.test(errorText(error)) ||
  ((error as { overloaded?: unknown } | null)?.overloaded === true &&
    /durable object is overloaded/iu.test(errorText(error)))

/**
 * The request to hand over, and the same request to serve here if the object never runs it. Handing
 * a request over consumes its body, so a small one is read first and both carry it, whether or not
 * its length was declared (the desktop's proxy streamed bodies without one). A large body is streamed
 * to the object and cannot be served here afterwards.
 */
async function handover(request: Request): Promise<{ sent: Request; kept: Request | null }> {
  if (request.body === null) return { sent: request, kept: request }
  const length = request.headers.get('content-length')
  if (length !== null && !(/^\d+$/u.test(length) && Number(length) <= KEPT_BODY_BYTES))
    return { sent: request, kept: null }
  const { body, whole } =
    length === null
      ? await upTo(request.body, KEPT_BODY_BYTES)
      : { body: await request.arrayBuffer(), whole: true }
  const again = () =>
    new Request(request, { method: request.method, body, duplex: 'half' } as RequestInit)
  return { sent: again(), kept: whole ? again() : null }
}

/** The body in one piece when it ends within `limit` bytes, otherwise a stream of all of it. */
async function upTo(
  source: ReadableStream<Uint8Array>,
  limit: number
): Promise<{ body: BodyInit; whole: boolean }> {
  const reader = source.getReader()
  const read: Uint8Array<ArrayBuffer>[] = []
  let size = 0
  while (size <= limit) {
    const { done, value } = await reader.read()
    if (done) return { body: await new Blob(read).arrayBuffer(), whole: true }
    read.push(value as Uint8Array<ArrayBuffer>)
    size += value.byteLength
  }
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = read.shift()
      if (next) return controller.enqueue(next)
      const { done, value } = await reader.read()
      if (done) controller.close()
      else controller.enqueue(value)
    },
    cancel: (reason) => reader.cancel(reason),
  })
  return { body, whole: false }
}

/**
 * Serves a request in a `RequestRunner` Durable Object, which runs the same handler as this Worker.
 *
 * Workers Free allows a Worker invocation 10 ms of CPU, and an authenticated request needs about
 * that much for the database driver alone, so sustained use failed with empty 503s (adea#292,
 * Dec 22). A Durable Object invocation has its own budget (30 s), as `PasswordHasher` already
 * relies on: here the Worker only waits.
 *
 * Resolves the object's response, or the request for the caller to serve itself: the binding is
 * absent (local dev, tests, Previews), a runner does not serve it, or the object never ran it. A
 * read is also served here after any other failure. A write whose outcome is unknown is never run a
 * second time, nor is one whose body is gone: its error is the caller's to answer.
 */
export function createRequestRunner(now: () => number = Date.now) {
  let pausedUntil = 0
  return async (
    request: Request,
    namespace: RequestRunnerNamespace | undefined,
    version?: RunnerVersion
  ): Promise<Response | Request> => {
    if (!namespace || now() < pausedUntil) return request
    if (!runnerServes(request, new URL(request.url).pathname)) return request
    const { sent, kept } = await handover(request)
    const id = namespace.idFromName(requestRunnerName(version))
    let response: Response
    try {
      response = await namespace.get(id as never, { locationHint: 'enam' }).fetch(sent)
    } catch (error) {
      if (allowanceSpent(error)) pausedUntil = now() + REQUEST_RUNNER_PAUSE_MS
      console.error(JSON.stringify({ event: 'request_runner_failure', message: errorText(error) }))
      const readable = request.method === 'GET' || request.method === 'HEAD'
      if (kept && (readable || certainlyNotRun(error)) && !request.signal.aborted) return kept
      throw error
    }
    if (response.headers.has(REFUSED_HEADER)) {
      if (kept) return kept
      throw new Error('REQUEST_RUNNER_VERSION')
    }
    const pause = response.headers.get(PAUSE_HEADER)
    if (pause === null) return response
    pausedUntil = now() + Number(pause)
    const own = new Response(response.body, response)
    own.headers.delete(PAUSE_HEADER)
    return own
  }
}

export const serveOnRunner = createRequestRunner()

type DayCount = Readonly<{ day: number; count: number }>
type DayRunners = Readonly<{ day: number; names: readonly string[] }>

/** What the runners keep in a Durable Object's storage: numbers and version names, about no one. */
type RunnerStorage = Readonly<{
  get<T>(key: 'served' | 'runners'): Promise<T | undefined>
  put(
    key: 'served' | 'runners',
    value: DayCount | DayRunners,
    options?: { allowUnconfirmed: boolean }
  ): Promise<void>
}>

const dayOf = (at: number) => Math.floor(at / DAY_MS)

/**
 * The requests one object served today, and how the day's other runners add to them.
 *
 * It is stored within {@link COUNT_WRITE_MS} of a request, by a timer that itself keeps the object
 * from going idle first, so going idle loses nothing; a reset loses those few seconds at most. That
 * is at most 17,280 rows a day of the plan's 100,000, and only while requests arrive.
 */
export class RunnerCount {
  #served: DayCount = { day: 0, count: 0 }
  #others: DayCount = { day: -1, count: 0 }
  #othersReadAt = Number.NEGATIVE_INFINITY
  #writing = false

  constructor(
    private readonly storage: RunnerStorage,
    /** What the day's other runners served (`servedByOthers`). */
    private readonly readOthers: (day: number) => Promise<number>,
    private readonly now: () => number = Date.now,
    private readonly later: (run: () => void, ms: number) => unknown = (run, ms) =>
      setTimeout(run, ms)
  ) {}

  async load(): Promise<void> {
    // An unreadable count starts again at none: better than an object that cannot start.
    const stored = await this.storage.get<DayCount>('served').catch(() => undefined)
    this.#served = stored ?? this.#served
  }

  /** How many requests this object served on `day`. */
  on(day: number): number {
    return this.#served.day === day ? this.#served.count : 0
  }

  /** Counts one request. Past the daily limit, the ms until the next UTC day; otherwise null. */
  add(): number | null {
    const at = this.now()
    const day = dayOf(at)
    this.#served = { day, count: this.on(day) + 1 }
    this.#store()
    this.#askOthers(at, day)
    const others = this.#others.day === day ? this.#others.count : 0
    return this.#served.count + others > REQUEST_RUNNER_DAILY_LIMIT ? (day + 1) * DAY_MS - at : null
  }

  #store(): void {
    if (this.#writing) return
    this.#writing = true
    this.later(() => {
      this.#writing = false
      // A failed write is made good by the next request's.
      // Unconfirmed: no response waits for it.
      const options = { allowUnconfirmed: true }
      void this.storage.put('served', this.#served, options).catch(() => undefined)
    }, COUNT_WRITE_MS)
  }

  /** Reads the others beside the request, never before it: on a start, a new day, and now and then. */
  #askOthers(at: number, day: number): void {
    if (this.#others.day === day && at - this.#othersReadAt < OTHERS_READ_MS) return
    // One attempt at a time, and after a failed one the next is as soon as a count is stored.
    if (at - this.#othersReadAt < COUNT_WRITE_MS) return
    this.#othersReadAt = at
    void this.readOthers(day).then(
      (count) => {
        this.#others = { day, count }
      },
      () => undefined
    )
  }
}

/** The registry's part: notes that `name` serves on `day`, and answers the day's other runners. */
export async function registerRunner(
  storage: RunnerStorage,
  day: number,
  name: string
): Promise<readonly string[]> {
  const stored = await storage.get<DayRunners>('runners')
  const names = stored?.day === day ? stored.names : []
  if (!names.includes(name)) await storage.put('runners', { day, names: [...names, name] })
  return names.filter((other) => other !== name)
}

/**
 * How many requests the day's other runners served, so that the daily limit holds across versions:
 * one call to the registry and one to each other version deployed today.
 */
export async function servedByOthers(
  namespace: RequestRunnerNamespace,
  name: string,
  day: number
): Promise<number> {
  const runner = (other: string) =>
    namespace.get(namespace.idFromName(other) as never, { locationHint: 'enam' })
  const others = await runner(RUNNER_REGISTRY).registerToday(day, name)
  const served = await Promise.all(others.map((other) => runner(other).servedOn(day)))
  return served.reduce((sum, count) => sum + count, 0)
}

const insideRunner = new AsyncLocalStorage<true>()

/**
 * Whether this code serves a request in a runner object. An object outlives its requests, so
 * nothing closes a request's sockets for it, as the end of a Worker invocation does. The Worker and
 * the object can share an isolate, so this follows the request, not the module.
 */
export const servedByRunner = (): boolean => insideRunner.getStore() === true

/**
 * Serves one request inside the object, and counts it. An object running another version's code than
 * its name says (a deploy still spreading) refuses it unrun. An error of the request's own code is
 * answered here, so that one the Worker sees thrown is always the platform's.
 */
export async function runInRunner(
  runner: Readonly<{ name?: string; version: RunnerVersion; count: Pick<RunnerCount, 'add'> }>,
  serve: () => Promise<Response> | Response
): Promise<Response> {
  const pause = runner.count.add()
  if (runner.name !== undefined && runner.name !== requestRunnerName(runner.version))
    return new Response(null, { status: 503, headers: { [REFUSED_HEADER]: '1' } })
  let response: Response
  try {
    response = await insideRunner.run(true, async () => serve())
  } catch (error) {
    console.error(JSON.stringify({ event: 'request_runner_error', message: errorText(error) }))
    return new Response('Workspace entry is temporarily unavailable', {
      status: 503,
      headers: { 'cache-control': 'private, no-store' },
    })
  }
  if (pause === null) return response
  const paused = new Response(response.body, response)
  paused.headers.set(PAUSE_HEADER, String(pause))
  return paused
}
