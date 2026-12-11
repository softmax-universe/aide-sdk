/**
 * The app end of AIDE 2. PROTOCOL.md in this repository is the whole protocol: four verbs (chat, act, subscribe,
 * pull) and a registration of the app's sensors and actuators. An app registers what it has and calls
 * `chat.send`; everything on the wire is this file's work. Nothing here reads a contract or a schema: what the
 * cogent sends is checked for the envelope's shape only, and an actuator's or a sensor's own closure is the judge
 * of its arguments.
 */

/** A failure with the protocol's kind for it (`invalid`, `busy`, `paused`, ...) or one of this client's own. */
export class AideError extends Error {
  override readonly name = 'AideError'
  constructor(
    /**
     * A kind from PROTOCOL.md, or one this client adds: `transport_unavailable` (the socket closed or no answer
     * came in time, so the outcome is unknown), `unauthorized` (the relay refused the credential), `discarded`,
     * and the workspace client's `workspace_request_failed` and `player_missing`. Of the relay's own refusals,
     * `starting` and `unavailable` are tried again by this client and `paused`, `gone` and `forbidden` are final.
     */
    readonly kind: string,
    message: string,
    /**
     * The error's `data` besides its kind, such as `retry_after_ms`, `reason` or `until`; for a failure of the
     * workspace client, the HTTP `status` and the response's `detail`.
     */
    readonly data?: Readonly<Record<string, unknown>>
  ) {
    super(message)
  }
}

/** Synchronous host-owned storage. Browser Storage satisfies this interface without an adapter. */
export interface PendingStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
  key(index: number): string | null
  readonly length: number
}

/** The text WebSocket operations this client uses; no DOM types are required. */
export interface AideWebSocket {
  addEventListener(type: 'open', listener: () => void): void
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
  addEventListener(type: 'close', listener: (event: { code: number }) => void): void
  addEventListener(type: 'error', listener: () => void): void
  send(data: string): void
  close(code?: number): void
}

/** Called for every connection, including reconnects. It returns a socket that is still connecting. */
export type AideWebSocketFactory = (url: string, protocol: string) => AideWebSocket

/** A JSON Schema (2020-12). It is advice to the cogent; this client never validates against it. */
export type JsonSchema = Readonly<Record<string, unknown>>

/** The program. `id` is the same on every run. */
export interface AideApp {
  id: string
  name?: string
  version?: string
  kind?: string
}

/** The Softmax coworld, and the league in it, that this app is a client of. */
export interface AideCoworld {
  id: string
  league?: string
}

/** Something the cogent can do in the app. */
export interface AideActuator<Args = any, Result = unknown> {
  /** Unique among the app's actuators; `^[a-z][a-z0-9_]{0,63}$`. */
  name: string
  description: string
  /** What `run` takes. Give ranges and steps (`minimum`, `maximum`, `multipleOf`, `enum`) where they exist. */
  args?: JsonSchema
  result?: JsonSchema
  /**
   * Does it, and returns what there is to say (any JSON value, or nothing). To refuse, throw an `AideError` whose
   * kind is `invalid`, `failed`, `forbidden`, `busy` or `not_found`; anything else thrown is answered as `failed`
   * with its message. The arguments arrive as the cogent sent them: check them here.
   */
  run(args: Args): Result | Promise<Result>
}

/** Something the cogent can watch (`subscribe`), ask for (`pull`), or both. */
export interface AideSensor<Value = unknown, Args = any> {
  /** Unique among the app's sensors; `^[a-z][a-z0-9_]{0,63}$`. */
  name: string
  description: string
  /** What it reports. */
  value?: JsonSchema
  /** Pushed to the cogent while it is subscribed, no more often than every `minIntervalMs`. */
  subscribe?:
    | {
        /** Only the newest reading matters. */
        reports: 'state'
        minIntervalMs: number
        /** The whole reading, now. Called when subscribed and after `changed()`, at most once per interval. */
        read(): Value | Promise<Value>
      }
    | {
        /** Each event matters. */
        reports: 'events'
        minIntervalMs: number
        /** How many events are held between two pushes before the oldest are let go. Default 256. */
        buffer?: number
      }
  /** One reading on request, with arguments: for data too costly to push. It may take as long as it needs. */
  pull?: {
    args?: JsonSchema
    /** Refuses as an actuator's `run` does; `too_large` is also a kind it may throw. */
    read(args: Args): unknown | Promise<unknown>
  }
}

/** What registering a sensor returns. */
export interface AideSensorHandle {
  /**
   * A `state` sensor's reading may have changed. Cheap, and safe to call on every frame: while the cogent is
   * subscribed the client calls `read()` at most once per interval and pushes only a reading that differs from the
   * last one pushed.
   */
  changed(): void
  /** Adds an event to an `events` sensor. It is dropped when the cogent is not subscribed. */
  emit(event: unknown): void
  /** Takes the sensor out of the registration. */
  remove(): void
}

/** The episode the cogent attached to this connection in its `hello` answer. */
export interface AideEpisode {
  readonly appId: string
  readonly traceId: string
  readonly otelTraceId?: string
}

/** What a host can show of the link to the cogent. */
export interface AideConnection {
  /** `connecting` until the relay binds a socket, and again after each loss; `closed` once the lifetime ended. */
  readonly socket: 'connecting' | 'bound' | 'closed'
  /** Whether the cogent is connected to the relay. */
  readonly present: boolean
  /** Whether the cogent has answered this connection's `hello`: it knows the app and chat works. */
  readonly ready: boolean
  /** What the relay last said when it refused a request for want of a cogent, until the cogent is back. */
  readonly workspace?: 'starting' | 'paused' | 'gone'
  /** Why the link is not ready, when it is none of the above: a refused credential, a refused `hello`. */
  readonly error?: AideError
  /** The episode the cogent attached to this connection in its `hello` answer, if any. */
  readonly episode?: AideEpisode
}

/** One message of the thread. Members this client does not know are kept on the object. */
export interface AideMessage {
  seq: number
  role: 'user' | 'cogent'
  text: string
  at: string
  /** A question from the cogent: the person's next message is the answer. */
  asks?: boolean
}

/** A message the cogent has not taken yet. */
export interface AidePendingMessage {
  readonly id: string
  readonly text: string
  readonly context?: Readonly<Record<string, unknown>>
  readonly at: string
  /** Why it was not taken. It stays here until `retry` or `discard`. Absent while delivery is still tried. */
  readonly error?: AideError
}

export interface AideChatState {
  /** Whether the cogent is working on a message. */
  readonly busy: boolean
  /** A short phrase for what it is doing. */
  readonly activity?: string
  /** How the work on a message ended, when it failed. */
  readonly error?: { readonly code: string; readonly message: string; readonly until?: string }
}

/** The conversation between the person and their cogent. */
export interface AideChat {
  /** The thread this connection is in, once the cogent has said. */
  readonly thread: string | undefined
  /**
   * The thread's messages in order: its newest 200 when the thread is first read, everything after them as it
   * arrives, and what `earlier()` loaded before them. A new array each time it changes.
   */
  readonly messages: readonly AideMessage[]
  /** Messages sent here that the cogent has not taken, oldest first. A new array each time it changes. */
  readonly pending: readonly AidePendingMessage[]
  readonly state: AideChatState
  /**
   * Sends the person's message; `context` says what they have in front of them. Resolves when the cogent has the
   * message, not when it has answered. It is delivered again under one id while the workspace starts or the
   * connection fails. A rejection is also recorded on the message in `pending`, so it need not be caught.
   */
  send(text: string, context?: Record<string, unknown>): Promise<{ thread: string; seq: number }>
  /** Stops the work on the thread's newest message. Resolves to whether there was any. */
  cancel(): Promise<boolean>
  /** Sends a failed message in `pending` again. */
  retry(id: string): Promise<{ thread: string; seq: number }>
  /** Drops a message from `pending`. */
  discard(id: string): void
  /**
   * Loads the page of up to 200 messages before the oldest one held, for when the person scrolls back. Resolves
   * to whether still earlier ones remain, and rejects when the cogent cannot be asked now.
   */
  earlier(): Promise<boolean>
  /**
   * Each message as it joins the end of `messages`, the person's own included; not those `earlier()` loads.
   * Returns how to stop listening.
   */
  onMessage(listener: (message: AideMessage) => void): () => void
  /** Called whenever `thread`, `messages`, `pending` or `state` changed. Returns how to stop listening. */
  onChange(listener: () => void): () => void
}

export interface AideOptions {
  /** The socket's address (`ws:` or `wss:`), asked before every connection. It carries no credential. */
  prepareUrl: () => string | Promise<string>
  /**
   * The credential, asked before every connection. The client sends it as the socket's first frame,
   * `{"auth":{"token":...}}`, and nothing else until the relay binds.
   */
  credential: () => string | Promise<string>
  app: AideApp
  coworld?: AideCoworld
  /** Prose for the cogent: what the app is, what the person does in it, how to use its sensors and actuators. */
  guide?: string
  /** The client's lifetime. Aborting it closes the socket and ends everything. */
  signal: AbortSignal
  /** Defaults to the runtime's global `WebSocket`. */
  createWebSocket?: AideWebSocketFactory
  /** Keeps unsent chat messages across reloads, under `ide:<workspaceId>:aide2-outbox:`. */
  outbox?: { storage: PendingStorage; workspaceId: string }
  /**
   * What an app closure threw where the protocol has no answer to carry it: a state sensor's `read` during a
   * push, a reading or an event too large for one frame, a listener. Without it the error is thrown again outside
   * this client's stack, as an uncaught error.
   */
  onError?: (error: unknown) => void
}

const subprotocol = 'aide.2'
/** The methods this side receives that are notifications. Every frame has an id, so the method alone says. */
const notifications: ReadonlySet<string> = new Set(['chat.message', 'chat.state', 'aide.presence'])
const namePattern = /^[a-z][a-z0-9_]{0,63}$/
const otelTraceIdPattern = /^[0-9a-f]{32}$/
const zeroOtelTraceId = '00000000000000000000000000000000'
const episodeIdInvalidPattern = /[\p{White_Space}\p{Cc}]/u
const guideLimitBytes = 32 * 1024
/** This side's own time limit on a request it made. The outcome is unknown after it. */
const requestTimeoutMs = 30_000
/** Lost answers are retried this many times before the caller hears of them. */
const deliveryAttempts = 6
/** A starting workspace is waited for at most this many times, and for at most this long in all. */
const startingAttempts = 60
const startingDeadlineMs = 10 * 60_000
/** The shortest wait before a starting workspace is asked again, whatever the relay says. */
const startingRetryMs = 2000
/** The kinds a closure may refuse with. Anything else it throws is `failed`. */
const refusalKinds: ReadonlySet<string> = new Set(['not_found', 'invalid', 'failed', 'forbidden', 'busy', 'too_large'])
/** How many answered `act` ids a connection remembers, so that a repeated id is never run twice. */
const rememberedActs = 256
/** The most messages one `chat.history` answer carries, and how many of a thread's newest a first read takes. */
const historyPage = 200

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isEpisodeId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && !episodeIdInvalidPattern.test(value)

function parseEpisode(value: unknown): AideEpisode | undefined {
  if (!isObject(value)) return undefined
  const { appId, traceId, otelTraceId } = value
  if (!isEpisodeId(appId) || !isEpisodeId(traceId)) return undefined
  if (otelTraceId !== undefined && otelTraceId !== null) {
    if (
      typeof otelTraceId !== 'string' ||
      !otelTraceIdPattern.test(otelTraceId) ||
      otelTraceId === zeroOtelTraceId
    ) {
      return undefined
    }
    return { appId, traceId, otelTraceId }
  }
  return { appId, traceId }
}

const sameEpisode = (a: AideEpisode | undefined, b: AideEpisode | undefined) =>
  a === b ||
  (a !== undefined &&
    b !== undefined &&
    a.appId === b.appId &&
    a.traceId === b.traceId &&
    a.otelTraceId === b.otelTraceId)

const encoder = new TextEncoder()

/** `Promise.withResolvers`, which the embedding sites' browser targets predate. */
function resolvers<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((settle, refuse) => {
    resolve = settle
    reject = refuse
  })
  return { promise, resolve, reject }
}

/** Resolves after `ms`, or sooner when one of `signals` aborts. It never rejects: the caller looks at what changed. */
const pause = (ms: number, ...signals: AbortSignal[]) =>
  new Promise<void>((resolve) => {
    if (signals.some((signal) => signal.aborted)) return resolve()
    const done = () => {
      clearTimeout(timer)
      for (const signal of signals) signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    for (const signal of signals) signal.addEventListener('abort', done, { once: true })
  })

const asAideError = (thrown: unknown) =>
  thrown instanceof AideError
    ? thrown
    : new AideError('failed', thrown instanceof Error ? thrown.message : String(thrown))

/** The error member of an answer, as an `AideError`. */
function refusalOf(error: unknown) {
  const body = isObject(error) ? error : {}
  const data = isObject(body.data) ? body.data : undefined
  const kind = typeof data?.code === 'string' ? data.code : body.code === -32601 ? 'unsupported' : 'failed'
  return new AideError(kind, typeof body.message === 'string' ? body.message : 'The request was refused.', data)
}

const refusalText = (id: string | number, kind: string, message: string, data?: Record<string, unknown>) =>
  JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message, data: { ...data, code: kind } } })

/** The answer to a request whose closure threw. */
function thrownText(id: string | number, thrown: unknown) {
  const carried = (typeof thrown === 'object' && thrown !== null ? thrown : {}) as Record<string, unknown>
  const kind = typeof carried.kind === 'string' && refusalKinds.has(carried.kind) ? carried.kind : 'failed'
  const message = thrown instanceof Error ? thrown.message : String(thrown)
  return refusalText(id, kind, message, isObject(carried.data) ? carried.data : undefined)
}

/** One sensor's subscription on one connection. */
interface Subscription {
  sensor: AideSensor
  intervalMs: number
  /** The `seq` of the last push; the first is 1. */
  seq: number
  pushedAt: number
  timer?: ReturnType<typeof setTimeout>
  /** State: the JSON text last pushed, when the reading was last taken, and whether it may have changed since. */
  last?: string
  readAt: number
  due: boolean
  reading: boolean
  /** Events: the JSON text of each one not pushed yet, and how many older ones were let go. */
  events: string[]
  dropped: number
}

type SocketEvents = {
  bound(socket: Socket): void
  request(socket: Socket, id: string | number, method: string, params: Record<string, unknown>): void
  notification(socket: Socket, method: string, params: Record<string, unknown>): void
}

/** One connection to the relay. Its requests fail with `transport_unavailable` (outcome unknown) when it closes. */
class Socket {
  private readonly socket: AideWebSocket
  private readonly waiting = new Map<string, { promise: Promise<unknown>; settle: (reply: unknown) => void }>()
  /** The binding's frame limit. */
  private maxMessageBytes = 0
  bound = false
  open = true
  /** The close code, once closed. */
  code: number | undefined
  /** What the relay last said of the cogent; undefined until it has said. */
  present: boolean | undefined
  /** Aborted, and replaced, each time the relay announces the cogent after its first word on presence. */
  presenceTurn = new AbortController()
  private readonly end = new AbortController()
  /** Aborted when the socket has closed. */
  readonly ended = this.end.signal
  readonly subscriptions = new Map<string, Subscription>()
  /** The answer to each `act` id of this connection, or null while it runs. */
  readonly acts = new Map<string | number, string | null>()
  /** This connection's newest `hello`, until it is answered. */
  hello: { id: string; text: string } | undefined

  constructor(url: string, token: string, createWebSocket: AideWebSocketFactory, on: SocketEvents) {
    this.socket = createWebSocket(url, subprotocol)
    // Transport errors also close the socket; close owns recovery. Node transports require a listener.
    this.socket.addEventListener('error', () => {})
    // The credential is the first frame, and nothing follows it until the relay binds.
    this.socket.addEventListener('open', () => this.socket.send(JSON.stringify({ auth: { token } })))
    this.socket.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return
      let frame: unknown
      try {
        frame = JSON.parse(event.data)
      } catch {
        return
      }
      if (!isObject(frame)) return
      if (!this.bound) {
        const { binding } = frame
        if (!isObject(binding) || typeof binding.max_message_bytes !== 'number') return this.close()
        this.maxMessageBytes = binding.max_message_bytes
        this.bound = true
        // Frames can arrive in one task: everything a binding starts is done before the next one is read.
        return on.bound(this)
      }
      if (frame.jsonrpc !== '2.0') return
      const { id, method } = frame
      const params = isObject(frame.params) ? frame.params : {}
      if (typeof method === 'string') {
        if (notifications.has(method)) on.notification(this, method, params)
        else if (typeof id === 'string' || typeof id === 'number') on.request(this, id, method, params)
      } else if (typeof id === 'string') {
        this.waiting.get(id)?.settle(frame)
      }
    })
    this.socket.addEventListener('close', (event) => {
      this.open = false
      this.code = event.code
      for (const { settle } of [...this.waiting.values()]) settle(undefined)
      this.end.abort()
    })
  }

  close() {
    this.socket.close(1000)
  }

  /** Whether a frame of this text is one the relay carries. */
  fits(text: string) {
    return encoder.encode(text).length <= this.maxMessageBytes
  }

  /** Sends a frame that fits. A socket on its way down takes nothing; its close is what the caller hears of. */
  sendText(text: string) {
    try {
      if (this.open) this.socket.send(text)
    } catch {}
  }

  /** One delivery of a request. The same id again, while the first waits, is sent again and shares its answer. */
  request(id: string, method: string, params: object): Promise<unknown> {
    const lost = (message: string) => new AideError('transport_unavailable', message)
    if (!this.open) return Promise.reject(lost('The connection to your workspace was lost.'))
    const text = JSON.stringify({ jsonrpc: '2.0', id, method, params })
    if (!this.fits(text))
      return Promise.reject(new AideError('too_large', 'Message too large. Shorten it and send again.'))
    this.sendText(text)
    const existing = this.waiting.get(id)
    if (existing) return existing.promise
    const reply = resolvers<unknown>()
    const timer = setTimeout(() => settle(null), requestTimeoutMs)
    const settle = (frame: unknown) => {
      clearTimeout(timer)
      this.waiting.delete(id)
      if (!isObject(frame))
        return reply.reject(
          lost(
            frame === null
              ? 'Your workspace did not answer in time.'
              : 'The connection to your workspace was lost. Your request has not been discarded.'
          )
        )
      if ('error' in frame) return reply.reject(refusalOf(frame.error))
      reply.resolve(frame.result)
    }
    this.waiting.set(id, { promise: reply.promise, settle })
    return reply.promise
  }
}

/** What the chat needs of the link. */
interface Link {
  readonly signal: AbortSignal
  /** `method` under `id` on every delivery, until it is answered or refused. */
  call(method: string, params: object, id: string, signal: AbortSignal): Promise<unknown>
  /** `method` once, on the socket bound now. */
  ask(method: string, params: object): Promise<unknown>
  report(error: unknown): void
}

type Receipt = { thread: string; seq: number }

/** An outbox entry as stored. `app` and `coworld` keep two apps that share storage from sending each other's. */
type Stored = {
  app: string
  coworld: string | null
  text: string
  context?: Record<string, unknown>
  at: string
  /** The message was refused; it is never sent again by itself. */
  failed?: { kind: string; message: string }
}

const isMessage = (value: unknown): value is AideMessage =>
  isObject(value) &&
  Number.isInteger(value.seq) &&
  (value.seq as number) >= 1 &&
  typeof value.role === 'string' &&
  typeof value.text === 'string'

/**
 * The messages of a `chat.history` answer whose `seq` rises from above `after` to below `before`. An answer for
 * another thread than `thread`, which the client left while it waited, is no page at all.
 */
function pageOf(result: unknown, thread: string | undefined, after: number, before = Infinity) {
  const page = isObject(result) ? result : {}
  if (page.thread !== thread) return undefined
  const messages: AideMessage[] = []
  for (const message of Array.isArray(page.messages) ? page.messages : []) {
    if (isMessage(message) && message.seq > (messages.at(-1)?.seq ?? after) && message.seq < before)
      messages.push(message)
  }
  return { messages, more: page.more === true, busy: page.busy }
}

/** The relay could not carry the request, or no answer came: the same request, under its id, may be tried again. */
const retryable = (error: AideError) => error.kind === 'transport_unavailable' || error.kind === 'unavailable'

/** A failure that is not a refusal of the message: it is sent again under the same id. */
const outcomeUnknown = (error: AideError) => retryable(error) || error.kind === 'starting'

class Chat implements AideChat {
  thread: string | undefined
  messages: readonly AideMessage[] = []
  pending: readonly AidePendingMessage[] = []
  state: AideChatState = { busy: false }
  /** The `seq` after which the history is read next: the newest message held, or where a first read starts. */
  private lastSeq = 0
  private reading = false
  private readAgain = false
  /** Messages are delivered one at a time, in the order they were sent. */
  private tail: Promise<void> = Promise.resolve()
  private readonly aborts = new Map<string, AbortController>()
  private readonly messageListeners = new Set<(message: AideMessage) => void>()
  private readonly changeListeners = new Set<() => void>()
  private readonly prefix: string

  constructor(
    private readonly link: Link,
    private readonly app: string,
    private readonly coworld: string | null,
    private readonly outbox: AideOptions['outbox']
  ) {
    // Under the workspace's own prefix, so a reset forgets them with everything else kept for it. The segment
    // differs from 0.4's `aide-outbox`, whose AIDE 1.0.0 entries this client never reads.
    this.prefix = `ide:${outbox?.workspaceId}:aide2-outbox:`
    for (const entry of this.stored()) {
      this.pending = [...this.pending, entry]
      if (!entry.error) this.deliver(entry.id).catch(() => {})
    }
  }

  /** What an earlier run of this app left unsent, oldest first. */
  private stored() {
    const found: AidePendingMessage[] = []
    if (!this.outbox) return found
    const { storage } = this.outbox
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index)
      if (!key?.startsWith(this.prefix)) continue
      let saved: unknown
      try {
        saved = JSON.parse(storage.getItem(key) ?? 'null')
      } catch {
        continue
      }
      if (!isObject(saved) || saved.app !== this.app || saved.coworld !== this.coworld) continue
      if (typeof saved.text !== 'string' || typeof saved.at !== 'string') continue
      const failed = isObject(saved.failed) ? saved.failed : undefined
      found.push({
        id: key.slice(this.prefix.length),
        text: saved.text,
        ...(isObject(saved.context) && { context: saved.context }),
        at: saved.at,
        ...(failed && { error: new AideError(String(failed.kind), String(failed.message)) }),
      })
    }
    return found.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
  }

  private store(entry: AidePendingMessage) {
    if (!this.outbox) return
    const saved: Stored = {
      app: this.app,
      coworld: this.coworld,
      text: entry.text,
      ...(entry.context && { context: { ...entry.context } }),
      at: entry.at,
      // An unknown outcome is not a refusal: the next run sends the message again under its id.
      ...(entry.error &&
        !outcomeUnknown(entry.error) && { failed: { kind: entry.error.kind, message: entry.error.message } }),
    }
    // Storage that is full or refused must not stop the message: it is sent, and only its keeping is lost.
    try {
      this.outbox.storage.setItem(this.prefix + entry.id, JSON.stringify(saved))
    } catch (error) {
      this.link.report(error)
    }
  }

  private unstore(id: string) {
    try {
      this.outbox?.storage.removeItem(this.prefix + id)
    } catch (error) {
      this.link.report(error)
    }
  }

  private forget(id: string) {
    this.aborts.get(id)?.abort()
    this.aborts.delete(id)
    this.unstore(id)
    this.pending = this.pending.filter((entry) => entry.id !== id)
    this.changed()
  }

  private changed() {
    for (const listener of [...this.changeListeners]) {
      try {
        listener()
      } catch (error) {
        this.link.report(error)
      }
    }
  }

  private append(added: AideMessage[]) {
    if (!added.length) return
    this.messages = this.messages.concat(added)
    this.lastSeq = added[added.length - 1]!.seq
    for (const message of added) {
      for (const listener of [...this.messageListeners]) {
        try {
          listener(message)
        } catch (error) {
          this.link.report(error)
        }
      }
    }
    this.changed()
  }

  private setBusy(busy: unknown) {
    if (typeof busy !== 'boolean' || busy === this.state.busy) return
    this.state = busy ? { ...this.state, busy } : { busy, ...(this.state.error && { error: this.state.error }) }
    this.changed()
  }

  /** The cogent answered a `hello`: the thread it chose, and whatever was said while this app was away. */
  greeted(chat: Record<string, unknown>) {
    const thread = typeof chat.thread === 'string' ? chat.thread : undefined
    if (thread !== this.thread) {
      this.thread = thread
      this.messages = []
      this.changed()
    }
    // A thread not read yet is read from its newest page on; `earlier()` loads what came before.
    const newest = typeof chat.last_seq === 'number' ? chat.last_seq : 0
    if (!this.messages.length) this.lastSeq = Math.max(0, newest - historyPage)
    this.setBusy(chat.busy)
    void this.catchUp()
  }

  /** Reads the history after `lastSeq`, page by page. */
  private async catchUp() {
    if (this.reading) {
      this.readAgain = true
      return
    }
    this.reading = true
    try {
      for (;;) {
        this.readAgain = false
        const result = await this.link.ask('chat.history', { after_seq: this.lastSeq })
        const page = pageOf(result, this.thread, this.lastSeq)
        this.append(page?.messages ?? [])
        this.setBusy(page?.busy)
        if (!(page?.more && page.messages.length) && !this.readAgain) break
      }
    } catch {
      // The next `hello`, or the next skipped `seq`, reads it again.
    } finally {
      this.reading = false
    }
  }

  notified(method: string, params: Record<string, unknown>) {
    if (params.thread !== this.thread) return
    if (method === 'chat.message') {
      const { message } = params
      if (!isMessage(message) || message.seq <= this.lastSeq) return
      // A skipped `seq` is a push that was missed. The history has it, and this message after it.
      if (message.seq === this.lastSeq + 1) this.append([message])
      else void this.catchUp()
    } else if (method === 'chat.state') {
      const { activity, error } = params
      this.state = {
        busy: params.busy === true,
        ...(typeof activity === 'string' && { activity }),
        ...(isObject(error) && {
          error: {
            code: String(error.code),
            message: String(error.message),
            ...(typeof error.until === 'string' && { until: error.until }),
          },
        }),
      }
      this.changed()
    }
  }

  async earlier() {
    const oldest = this.messages[0]?.seq ?? 1
    if (oldest <= 1) return false
    const after = Math.max(0, oldest - 1 - historyPage)
    const result = await this.link.ask('chat.history', { after_seq: after, limit: oldest - 1 - after })
    const page = pageOf(result, this.thread, after, oldest)
    // Unless the list was replaced or extended backwards meanwhile, the page goes in front of it.
    if (page && this.messages[0]?.seq === oldest) {
      // Nothing where messages should be means there is nothing to scroll back to.
      if (!page.messages.length) return false
      this.messages = page.messages.concat(this.messages)
      this.changed()
    }
    return (this.messages[0]?.seq ?? 1) > 1
  }

  private deliver(id: string): Promise<Receipt> {
    const sent = this.tail.then(async () => {
      const entry = this.pending.find((candidate) => candidate.id === id)
      if (!entry || entry.error) throw new AideError('discarded', 'The message was discarded before it was sent.')
      const abort = new AbortController()
      this.aborts.set(id, abort)
      try {
        const params = { text: entry.text, ...(entry.context && { context: entry.context }) }
        const receipt = (await this.link.call('chat.send', params, id, abort.signal)) as Receipt
        this.forget(id)
        return receipt
      } catch (thrown) {
        // A closed client, or a discarded message, is not a refusal: what is stored stays as it is.
        if (this.link.signal.aborted || abort.signal.aborted) throw thrown
        const error = asAideError(thrown)
        this.aborts.delete(id)
        const failed = { ...entry, error }
        this.pending = this.pending.map((candidate) => (candidate.id === id ? failed : candidate))
        this.store(failed)
        this.changed()
        throw error
      }
    })
    this.tail = sent.then(
      () => {},
      () => {}
    )
    return sent
  }

  send(text: string, context?: Record<string, unknown>) {
    const entry: AidePendingMessage = {
      id: crypto.randomUUID(),
      text,
      ...(context && { context }),
      at: new Date().toISOString(),
    }
    this.store(entry)
    this.pending = [...this.pending, entry]
    this.changed()
    const sent = this.deliver(entry.id)
    // The failure is also on the entry in `pending`, so a caller that does not wait is not an unhandled rejection.
    sent.catch(() => {})
    return sent
  }

  retry(id: string) {
    const entry = this.pending.find((candidate) => candidate.id === id)
    if (!entry?.error) return Promise.reject(new AideError('not_found', 'No failed message has this id.'))
    // A refused id stays refused; an id whose outcome is unknown must be kept, or the message could arrive twice.
    const again: AidePendingMessage = {
      id: outcomeUnknown(entry.error) ? id : crypto.randomUUID(),
      text: entry.text,
      ...(entry.context && { context: entry.context }),
      at: entry.at,
    }
    this.unstore(id)
    this.store(again)
    this.pending = this.pending.map((candidate) => (candidate.id === id ? again : candidate))
    this.changed()
    const sent = this.deliver(again.id)
    sent.catch(() => {})
    return sent
  }

  discard(id: string) {
    if (this.pending.some((entry) => entry.id === id)) this.forget(id)
  }

  async cancel() {
    const result = await this.link.ask('chat.cancel', {})
    return isObject(result) && result.cancelled === true
  }

  onMessage(listener: (message: AideMessage) => void) {
    this.messageListeners.add(listener)
    return () => void this.messageListeners.delete(listener)
  }

  onChange(listener: () => void) {
    this.changeListeners.add(listener)
    return () => void this.changeListeners.delete(listener)
  }
}

/** An app's link to its person's cogent. Made by `connectAide`. */
class Aide {
  readonly chat: AideChat
  /** Resolves when the lifetime has ended and the socket is closed. It never rejects: see `connection.error`. */
  readonly closed: Promise<void>
  private readonly talk: Chat
  private readonly signal: AbortSignal
  private readonly sensors = new Map<string, AideSensor>()
  private readonly actuators = new Map<string, AideActuator>()
  private state: AideConnection = { socket: 'connecting', present: false, ready: false }
  private readonly connectionListeners = new Set<(connection: AideConnection) => void>()
  /** The socket bound now. */
  private socket: Socket | undefined
  /** Settles with the next bound socket; replaced when that socket closes. */
  private next = resolvers<Socket>()
  /** Aborted to cut a backoff short. */
  private wake = new AbortController()
  private helloQueued = false

  constructor(private readonly options: AideOptions) {
    const { app, coworld, guide, signal } = options
    if (typeof app?.id !== 'string' || !app.id) throw new AideError('invalid', 'An app needs an id.')
    if (guide !== undefined && encoder.encode(guide).length > guideLimitBytes)
      throw new AideError('invalid', 'The guide is longer than 32 KiB.')
    signal.throwIfAborted()
    this.signal = signal
    this.next.promise.catch(() => {})
    this.talk = new Chat(
      {
        signal,
        call: (method, params, id, until) => this.call(method, params, id, until),
        ask: (method, params) => this.ask(method, params),
        report: (error) => this.report(error),
      },
      app.id,
      coworld?.id ?? null,
      options.outbox
    )
    this.chat = this.talk
    this.closed = this.run()
  }

  /** The link's state now. A new object each time it changes. */
  get connection() {
    return this.state
  }

  /** Called with each new state of the link. Returns how to stop listening. */
  onConnection(listener: (connection: AideConnection) => void): () => void {
    this.connectionListeners.add(listener)
    return () => void this.connectionListeners.delete(listener)
  }

  /** Connect now instead of after the current backoff. */
  reconnect() {
    this.wake.abort()
  }

  /** Adds an actuator to the registration. After connection this sends `hello` again. */
  actuator<Args = any, Result = unknown>(definition: AideActuator<Args, Result>) {
    const { name } = definition
    if (!namePattern.test(name)) throw new AideError('invalid', `An actuator's name cannot be ${JSON.stringify(name)}.`)
    if (this.actuators.has(name)) throw new AideError('invalid', `There is already an actuator named ${name}.`)
    this.actuators.set(name, definition)
    this.registrationChanged()
    return {
      remove: () => {
        if (this.actuators.get(name) !== definition) return
        this.actuators.delete(name)
        this.registrationChanged()
      },
    }
  }

  /** Adds a sensor to the registration. After connection this sends `hello` again. */
  sensor<Value = unknown, Args = any>(definition: AideSensor<Value, Args>): AideSensorHandle {
    const { name, subscribe, pull } = definition
    if (!namePattern.test(name)) throw new AideError('invalid', `A sensor's name cannot be ${JSON.stringify(name)}.`)
    if (this.sensors.has(name)) throw new AideError('invalid', `There is already a sensor named ${name}.`)
    if (!subscribe && !pull)
      throw new AideError('invalid', `The sensor ${name} needs a subscribe part, a pull part or both.`)
    if (subscribe && !(subscribe.minIntervalMs >= 0))
      throw new AideError('invalid', `The sensor ${name} needs a minIntervalMs of zero or more.`)
    this.sensors.set(name, definition)
    this.registrationChanged()
    const subscription = () => {
      const held = this.socket?.subscriptions.get(name)
      return held?.sensor === definition ? held : undefined
    }
    return {
      changed: () => {
        if (subscribe?.reports !== 'state') throw new TypeError(`The sensor ${name} does not report state.`)
        const held = subscription()
        if (!held) return
        held.due = true
        this.schedule(this.socket!, held)
      },
      emit: (event) => {
        if (subscribe?.reports !== 'events') throw new TypeError(`The sensor ${name} does not report events.`)
        // Taken as it is now: the app may change the object afterwards.
        const text = JSON.stringify(event)
        if (text === undefined) throw new TypeError(`An event of the sensor ${name} must be a JSON value.`)
        const held = subscription()
        if (!held) return
        held.events.push(text)
        if (held.events.length > (subscribe.buffer ?? 256)) {
          held.events.shift()
          held.dropped++
        }
        this.schedule(this.socket!, held)
      },
      remove: () => {
        if (this.sensors.get(name) !== definition) return
        this.sensors.delete(name)
        const held = subscription()
        if (held) this.unsubscribe(this.socket!, name)
        this.registrationChanged()
      },
    }
  }

  private report(error: unknown) {
    if (this.options.onError) return this.options.onError(error)
    setTimeout(() => {
      throw error
    })
  }

  private setConnection(patch: { -readonly [K in keyof AideConnection]?: AideConnection[K] }) {
    const next: { -readonly [K in keyof AideConnection]: AideConnection[K] } = { ...this.state, ...patch }
    for (const key of ['workspace', 'error', 'episode'] as const) if (next[key] === undefined) delete next[key]
    const keys = ['socket', 'present', 'ready', 'workspace', 'error'] as const
    if (keys.every((key) => next[key] === this.state[key]) && sameEpisode(next.episode, this.state.episode)) return
    this.state = next
    for (const listener of [...this.connectionListeners]) {
      try {
        listener(next)
      } catch (error) {
        this.report(error)
      }
    }
  }

  /** One socket at a time, opened again with backoff after every close, until the lifetime ends. */
  private async run() {
    const { signal } = this
    let fatal: AideError | undefined
    try {
      for (let delay = 1000; !signal.aborted; delay = Math.min(delay * 2, 30_000)) {
        const url = await this.options.prepareUrl()
        const token = await this.options.credential()
        if (signal.aborted) break
        if (typeof token !== 'string' || !token)
          throw new AideError('unauthorized', 'There is no credential to connect with.')
        const socket = new Socket(
          url,
          token,
          this.options.createWebSocket ?? ((at, protocol) => new WebSocket(at, protocol)),
          {
            bound: (bound) => {
              delay = 1000
              this.socket = bound
              this.setConnection({
                socket: 'bound',
                present: false,
                ready: false,
                workspace: undefined,
                error: undefined,
                episode: undefined,
              })
              // `hello` is the first frame after the binding; whatever waited for a socket follows it.
              this.greet(bound)
              this.next.resolve(bound)
            },
            request: (from, id, method, params) => this.requested(from, id, method, params),
            notification: (from, method, params) => this.notified(from, method, params),
          }
        )
        const close = () => socket.close()
        signal.addEventListener('abort', close, { once: true })
        await new Promise((resolve) => socket.ended.addEventListener('abort', resolve))
        signal.removeEventListener('abort', close)
        for (const name of [...socket.subscriptions.keys()]) this.unsubscribe(socket, name)
        if (this.socket === socket) {
          this.socket = undefined
          this.next = resolvers<Socket>()
          this.next.promise.catch(() => {})
        }
        if (signal.aborted) break
        this.setConnection({
          socket: 'connecting',
          present: false,
          ready: false,
          episode: undefined,
          // The relay closes with 1008 a socket whose credential it does not take. The next try asks for it again.
          error:
            !socket.bound && socket.code === 1008
              ? new AideError('unauthorized', 'The relay refused the credential.')
              : undefined,
        })
        this.wake = new AbortController()
        await pause(delay, signal, this.wake.signal)
      }
    } catch (thrown) {
      // The address or the credential could not be had: the host's way of saying there is nothing to connect to.
      fatal = asAideError(thrown)
    }
    this.next.reject(signal.aborted ? signal.reason : fatal)
    this.setConnection({
      socket: 'closed',
      present: false,
      ready: false,
      episode: undefined,
      ...(fatal && !signal.aborted && { error: fatal }),
    })
  }

  private registration() {
    const { app, coworld, guide } = this.options
    return {
      app,
      ...(coworld && { coworld }),
      ...(guide !== undefined && { guide }),
      sensors: [...this.sensors.values()].map(({ name, description, value, subscribe, pull }) => ({
        name,
        description,
        ...(subscribe && { subscribe: { reports: subscribe.reports, min_interval_ms: subscribe.minIntervalMs } }),
        ...(pull && { pull: { ...(pull.args && { args: pull.args }) } }),
        ...(value && { value }),
      })),
      actuators: [...this.actuators.values()].map(({ name, description, args, result }) => ({
        name,
        description,
        ...(args && { args }),
        ...(result && { result }),
      })),
    }
  }

  /** Several registrations in one turn make one `hello`. */
  private registrationChanged() {
    if (this.helloQueued) return
    this.helloQueued = true
    void Promise.resolve().then(() => {
      this.helloQueued = false
      const socket = this.socket
      // Only while the cogent is present: with it away a request would wake the workspace, and the `hello` sent
      // when the relay announces it carries the registration as it is then. The subscriptions of the sensors still
      // registered go on; a removed sensor's ended when it was removed.
      if (socket?.open && socket.present !== false) this.greet(socket)
    })
  }

  /** Sends `hello`, and again while the workspace is starting or no answer comes. A later `hello` replaces it. */
  private greet(socket: Socket) {
    const body = this.registration()
    const text = JSON.stringify(body)
    // An unanswered `hello` that says the same is the same request: it keeps its id.
    const hello = { id: socket.hello?.text === text ? socket.hello.id : crypto.randomUUID(), text }
    socket.hello = hello
    const current = () => socket.open && socket.hello === hello
    void (async () => {
      const startedAt = Date.now()
      for (let attempt = 0, starting = 0; ;) {
        const reply = await socket.request(hello.id, 'hello', body).then(
          (result) => ({ result }),
          (error: unknown) => ({ error: asAideError(error) })
        )
        if (!current()) return
        if ('result' in reply) {
          socket.hello = undefined
          if (socket.present === false) return
          const episode = isObject(reply.result) ? parseEpisode(reply.result.episode) : undefined
          this.setConnection({ ready: true, workspace: undefined, error: undefined, episode })
          const chat = isObject(reply.result) && isObject(reply.result.chat) ? reply.result.chat : {}
          return this.talk.greeted(chat)
        }
        const { error } = reply
        if (error.kind === 'starting' && ++starting < startingAttempts && Date.now() - startedAt < startingDeadlineMs) {
          this.setConnection({ ready: false, workspace: 'starting', episode: undefined })
          const asked = error.data?.retry_after_ms
          // Presence turning true sends its own `hello`, which replaces this one.
          await pause(Math.max(startingRetryMs, typeof asked === 'number' ? asked : 0), socket.ended)
        } else if (retryable(error) && ++attempt < deliveryAttempts) {
          this.setConnection({ ready: false, episode: undefined })
          await pause(Math.min(1000 * 2 ** attempt, 15_000), socket.ended)
        } else if (error.kind === 'paused' || error.kind === 'gone') {
          return this.setConnection({ ready: false, workspace: error.kind, episode: undefined })
        } else {
          return this.setConnection({ ready: false, error, episode: undefined })
        }
        if (!current()) return
      }
    })()
  }

  private notified(socket: Socket, method: string, params: Record<string, unknown>) {
    if (method === 'chat.message' || method === 'chat.state') return this.talk.notified(method, params)
    if (method !== 'aide.presence' || typeof params.present !== 'boolean') return
    const first = socket.present === undefined
    socket.present = params.present
    // Every word on presence ends every subscription: the cogent left, or the one there now is a new connection.
    for (const name of [...socket.subscriptions.keys()]) this.unsubscribe(socket, name)
    if (!params.present) {
      if (!first) socket.hello = undefined
      return this.setConnection({ present: false, ready: false, episode: undefined })
    }
    // The relay's first word on presence needs no `hello`: the one sent at the binding is already on its way.
    if (first) return this.setConnection({ present: true, workspace: undefined })
    this.setConnection({ present: true, ready: false, workspace: undefined, episode: undefined })
    this.greet(socket)
    // After the `hello`, so that a request that waited for the cogent follows it.
    socket.presenceTurn.abort()
    socket.presenceTurn = new AbortController()
  }

  private noteRefusal(error: AideError) {
    if (error.kind === 'starting' || error.kind === 'paused' || error.kind === 'gone')
      this.setConnection({ ready: false, workspace: error.kind, episode: undefined })
  }

  private async ask(method: string, params: object) {
    const socket = this.socket
    if (!socket) throw new AideError('transport_unavailable', 'There is no connection to your workspace now.')
    try {
      return await socket.request(crypto.randomUUID(), method, params)
    } catch (thrown) {
      const error = asAideError(thrown)
      if (socket === this.socket) this.noteRefusal(error)
      throw error
    }
  }

  private async call(method: string, params: object, id: string, until: AbortSignal) {
    const signal = AbortSignal.any([this.signal, until])
    let startedAt: number | undefined
    for (let attempt = 0, starting = 0; ;) {
      signal.throwIfAborted()
      const socket = await new Promise<Socket>((resolve, reject) => {
        const abort = () => reject(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
        this.next.promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
      })
      signal.throwIfAborted()
      // Presence can turn true while the request is in flight: the retry must not wait for the turn after it.
      const turn = socket.presenceTurn.signal
      const reply = await socket.request(id, method, params).then(
        (result) => ({ result }),
        (error: unknown) => ({ error: asAideError(error) })
      )
      signal.throwIfAborted()
      if ('result' in reply) return reply.result
      const { error } = reply
      if (socket === this.socket) this.noteRefusal(error)
      if (error.kind === 'starting') {
        startedAt ??= Date.now()
        const left = startedAt + startingDeadlineMs - Date.now()
        if (++starting >= startingAttempts || left <= 0) throw error
        const asked = error.data?.retry_after_ms
        const delay = Math.min(left, Math.max(startingRetryMs, typeof asked === 'number' ? asked : 0))
        await pause(delay, signal, turn, socket.ended)
        continue
      }
      // The same id again is safe whatever happened: the cogent treats a repeated id as the same request.
      if (!retryable(error) || ++attempt >= deliveryAttempts) throw error
      await pause(Math.min(1000 * 2 ** attempt, 15_000), signal)
    }
  }

  private requested(socket: Socket, id: string | number, method: string, params: Record<string, unknown>) {
    switch (method) {
      case 'act':
        return void this.act(socket, id, params)
      case 'pull':
        return void this.pull(socket, id, params)
      case 'subscribe':
        return this.subscribe(socket, id, params)
      case 'unsubscribe':
        if (typeof params.sensor === 'string') this.unsubscribe(socket, params.sensor)
        return socket.sendText(JSON.stringify({ jsonrpc: '2.0', id, result: {} }))
      default:
        socket.sendText(refusalText(id, 'unsupported', `This app does not know the method ${method}.`))
    }
  }

  /** The answer to a request, as the text of its frame: the result of `work`, or the refusal it threw. */
  private async answer(socket: Socket, id: string | number, work: () => unknown) {
    try {
      const text = JSON.stringify({ jsonrpc: '2.0', id, result: await work() })
      return socket.fits(text) ? text : refusalText(id, 'too_large', 'The answer does not fit in one frame.')
    } catch (thrown) {
      return thrownText(id, thrown)
    }
  }

  private async act(socket: Socket, id: string | number, params: Record<string, unknown>) {
    // A repeated id is the same request: it gets the first answer again, and the actuator is not run again.
    const before = socket.acts.get(id)
    if (before !== undefined) return before === null ? undefined : socket.sendText(before)
    socket.acts.set(id, null)
    const text = await this.answer(socket, id, async () => {
      const actuator = typeof params.actuator === 'string' ? this.actuators.get(params.actuator) : undefined
      if (!actuator) throw new AideError('not_found', `This app has no actuator named ${String(params.actuator)}.`)
      const result = await actuator.run(params.args)
      return result === undefined ? {} : { result }
    })
    socket.acts.set(id, text)
    for (const [old, answered] of socket.acts) {
      if (socket.acts.size <= rememberedActs) break
      if (answered !== null) socket.acts.delete(old)
    }
    socket.sendText(text)
  }

  private async pull(socket: Socket, id: string | number, params: Record<string, unknown>) {
    socket.sendText(
      await this.answer(socket, id, async () => {
        const sensor = typeof params.sensor === 'string' ? this.sensors.get(params.sensor) : undefined
        if (!sensor?.pull)
          throw new AideError('not_found', `This app has no sensor named ${String(params.sensor)} to pull.`)
        return { value: (await sensor.pull.read(params.args)) ?? null }
      })
    )
  }

  private subscribe(socket: Socket, id: string | number, params: Record<string, unknown>) {
    const sensor = typeof params.sensor === 'string' ? this.sensors.get(params.sensor) : undefined
    const part = sensor?.subscribe
    if (!sensor || !part)
      return socket.sendText(
        refusalText(id, 'not_found', `This app has no sensor named ${String(params.sensor)} to subscribe to.`)
      )
    const asked = params.interval_ms ?? 0
    if (typeof asked !== 'number' || !Number.isFinite(asked) || asked < 0)
      return socket.sendText(refusalText(id, 'invalid', 'interval_ms must be a number of milliseconds, zero or more.'))
    const { name } = sensor
    // A second subscribe replaces the first. Events not pushed yet are still owed.
    const before = socket.subscriptions.get(name)
    clearTimeout(before?.timer)
    const held: Subscription = {
      sensor,
      intervalMs: Math.max(asked, part.minIntervalMs),
      seq: 0,
      pushedAt: -Infinity,
      readAt: -Infinity,
      due: true,
      reading: false,
      events: before?.events ?? [],
      dropped: before?.dropped ?? 0,
    }
    socket.subscriptions.set(name, held)
    socket.sendText(JSON.stringify({ jsonrpc: '2.0', id, result: { interval_ms: held.intervalMs } }))
    // A state sensor is pushed once at once; an events sensor when it has events.
    void this.push(socket, held)
  }

  private unsubscribe(socket: Socket, name: string) {
    clearTimeout(socket.subscriptions.get(name)?.timer)
    socket.subscriptions.delete(name)
  }

  /** Pushes when the interval allows: at once if it has passed, and never twice within it. */
  private schedule(socket: Socket, held: Subscription) {
    if (held.timer !== undefined || held.reading) return
    const wait = Math.max(0, Math.max(held.pushedAt, held.readAt) + held.intervalMs - performance.now())
    // Even with nothing to wait for, a turn later: what the app changes or emits in one turn makes one push.
    held.timer = setTimeout(() => {
      held.timer = undefined
      void this.push(socket, held)
    }, wait)
  }

  private async push(socket: Socket, held: Subscription) {
    const { name, subscribe: part } = held.sensor
    const live = () => socket.open && socket.subscriptions.get(name) === held
    if (!live() || !part) return
    const head = `{"jsonrpc":"2.0","id":"${crypto.randomUUID()}","method":"sense","params":{"sensor":${JSON.stringify(name)},"seq":${held.seq + 1},`
    if (part.reports === 'state') {
      if (!held.due || held.reading) return
      held.due = false
      held.reading = true
      let text: string | undefined
      try {
        text = JSON.stringify(await part.read())
        if (text === undefined) throw new TypeError(`The sensor ${name} read something that is not a JSON value.`)
      } catch (error) {
        this.report(error)
      }
      held.reading = false
      if (!live()) return
      held.readAt = performance.now()
      // The reading is compared as JSON text with the one last pushed: only a different one goes.
      if (text !== undefined && text !== held.last) {
        const frame = `${head}"value":${text}}}`
        if (socket.fits(frame)) {
          socket.sendText(frame)
          held.seq++
          held.last = text
          held.pushedAt = held.readAt
        } else this.report(new AideError('too_large', `A reading of the sensor ${name} does not fit in one frame.`))
      }
      if (held.due) this.schedule(socket, held)
      return
    }
    while (held.events.length) {
      // As many of the oldest as one frame holds; the rest wait for the next interval.
      let count = held.events.length
      let frame = ''
      for (; count > 0; count >>= 1) {
        frame = `${head}"events":[${held.events.slice(0, count).join(',')}],"dropped":${held.dropped}}}`
        if (socket.fits(frame)) break
      }
      if (count === 0) {
        held.events.shift()
        held.dropped++
        this.report(new AideError('too_large', `An event of the sensor ${name} does not fit in one frame.`))
        continue
      }
      socket.sendText(frame)
      held.events.splice(0, count)
      held.dropped = 0
      held.seq++
      held.pushedAt = performance.now()
      break
    }
    if (held.events.length) this.schedule(socket, held)
  }
}

export type { Aide }

/** Connects an app to its person's cogent, and keeps it connected until `options.signal` aborts. */
export function connectAide(options: AideOptions): Aide {
  return new Aide(options)
}
