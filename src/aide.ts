/**
 * The client end of the AIDE 1.0.0 relay (https://softmax.com/docs/aide): JSON-RPC 2.0 over one WebSocket per chat,
 * replies correlated by request id, and the few result and notification shapes the chat reads. The relay validates
 * every frame against the published contract; the parses here only narrow what the views use.
 */
import { z } from 'zod'
import { isUserMessage, type UserMessage } from './agent-contract'

/** A failure the relay path reports to the views, by its typed kind. */
export class RelayError extends Error {
  override readonly name = 'RelayError'
  constructor(
    readonly kind: string,
    message: string,
    readonly status?: number,
    readonly detail?: unknown
  ) {
    super(message)
  }
}

/** Refused message bytes cannot succeed unchanged, so no outbox retries them automatically. */
export function isPermanentSendFailure(error: unknown): error is RelayError {
  return (
    error instanceof RelayError &&
    ['invalid', 'too_large', 'id_reused', 'forbidden', 'unsupported'].includes(error.kind)
  )
}

/** Why a send was refused because model work cannot start, with the retry time in the viewer's local time. */
function inferenceUnavailableMessage(reason: string | null, until: string | null) {
  const retry = until ? ` Try again after ${new Date(until).toLocaleString()}.` : ''
  switch (reason) {
    case null:
      return 'Your workspace is renewing its model access. Please retry shortly.'
    case 'budget_exhausted':
      return `Your workspace's model allowance is exhausted.${retry}`
    case 'rate_limited':
      return `The model provider is busy.${retry}`
    case 'provider_unavailable':
      return `The model provider is temporarily unavailable.${retry}`
    default:
      return `Your workspace cannot start model work right now.${retry}`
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

/** The text WebSocket operations used by the relay client; no DOM types are required. */
export interface AideWebSocket {
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
  addEventListener(type: 'close', listener: (event: { code: number }) => void): void
  addEventListener(type: 'error', listener: () => void): void
  send(data: string): void
  close(code?: number): void
}

/** Called for every connection, including reconnects. */
export type AideWebSocketFactory = (url: string, protocol: string) => AideWebSocket

/** `Promise.withResolvers`, which the embedding sites' browser targets predate. */
export function resolvers<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((settle, refuse) => {
    resolve = settle
    reject = refuse
  })
  return { promise, resolve, reject }
}

/** The relay drops a request after 30 seconds; its dispatch may already have committed. */
const requestTimeoutMs = 30_000
/** Lost acknowledgements and refused deliveries are retried this many times before the caller hears of them. */
const deliveryAttempts = 6
/** A starting workspace is waited for at most this many times, and for at most this long in all. */
const startingAttempts = 60
const startingDeadlineMs = 10 * 60_000
/** A `starting` refusal's detail: the relay's own wait, which an earlier relay may leave out. */
const startingDetail = z.object({ retry_after_ms: z.number().int().optional() })
/** The shortest wait before a starting workspace is asked again, whatever the relay says. */
const startingRetryMs = 2000

export const sessionScope = z.discriminatedUnion('scope', [
  z.object({ scope: z.literal('workspace'), coworld: z.null(), league: z.null() }),
  z.object({ scope: z.literal('coworld'), coworld: z.string(), league: z.string() }),
])
export type SessionScope = z.infer<typeof sessionScope>
/** Who writes a session's messages to the agent: a person's chat, or the frontend itself. Absent means `user`. */
const sessionSource = z.enum(['user', 'surface'])
const pendingInput = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('approval'),
    request_id: z.uuid(),
    prompt: z.string(),
    choices: z.array(z.enum(['once', 'deny'])),
    description: z.string().optional(),
    command: z.string().optional(),
  }),
  z.object({ kind: z.literal('clarification'), request_id: z.uuid(), prompt: z.string() }),
])
/** An open string: `budget_exhausted`, `rate_limited`, `provider_unavailable`, `too_large`, `misconfigured`, or new. */
const errorClass = z.string()
export const terminalStatuses = ['completed', 'cancelled', 'failed', 'interrupted'] as const
/** The durable record of one unit of chat work (resource `requests`): its status and outcome are always readable. */
const chatRequest = z.object({
  request_id: z.uuid(),
  session_id: z.string(),
  origin: z.enum(['user', 'runtime']),
  status: z.enum(['queued', 'running', 'waiting', ...terminalStatuses]),
  created_at: z.string(),
  revision: z.number().int(),
  attempt: z.number().int(),
  in_history: z.boolean(),
  error: z.object({ class: errorClass.nullish(), code: z.string(), message: z.string() }).nullable(),
  waiting: z.object({ reason: errorClass.nullable(), until: z.string().nullable() }).nullable(),
  /** `state.get` only, while `in_history` is false: the `chat.send` messages, or `message_omitted` when too large. */
  messages: z.array(z.custom<UserMessage>(isUserMessage)).optional(),
  message_omitted: z.literal(true).optional(),
})
export type ChatRequest = z.infer<typeof chatRequest>
const aideSession = z.object({
  id: z.string(),
  revision: z.number().int().optional(),
  pending: z.array(pendingInput),
  requests: z.array(chatRequest),
  source: sessionSource.optional(),
})
/** A session as `state.list` lists it: delegated child sessions name their parent. */
const listedSession = aideSession.extend({
  parent_session_id: z.string().nullable(),
  title: z.string().optional(),
  started_at: z.string(),
  scope: sessionScope,
})
export type ListedSession = z.infer<typeof listedSession>
/** A Coworld's delegated work item (resource `tasks`). */
const task = z.object({
  id: z.string(),
  scope_id: z.string(),
  goal_id: z.string().nullable(),
  title: z.string(),
  description: z.string(),
  summary: z.string(),
  status: z.enum(['proposed', 'pending', 'in_progress', 'completed', 'abandoned']),
  priority: z.enum(['normal', 'high']).optional(),
  outcome: z.enum(['succeeded', 'failed', 'inconclusive', 'abandoned']).nullable(),
  waiting_on: z.object({ detail: z.string() }).nullable(),
  revision: z.number().int().optional(),
})
export type Task = z.infer<typeof task>
const goal = z.object({
  id: z.string(),
  scope_id: z.string(),
  title: z.string(),
  description: z.string(),
  end_state: z.string(),
  status: z.enum(['active', 'parked', 'completed', 'abandoned']),
  summary: z.string(),
  revision: z.number().int().optional(),
})
export type AideGoal = z.infer<typeof goal>

const collection = { epoch: z.string(), revision: z.number().int() }
const listPage = <R extends string, T extends z.ZodType>(resource: R, item: T) =>
  z.object({ ...collection, resource: z.literal(resource), items: z.array(item), next_cursor: z.string().nullable() })
export type AideSession = z.infer<typeof aideSession>

/** A position in a request's progress: cursors order by `attempt`, then `seq`. */
export type Cursor = { attempt: number; seq: number }
export const isAfter = (a: Cursor, b: Cursor) => a.attempt > b.attempt || (a.attempt === b.attempt && a.seq > b.seq)
/** `seq` is contiguous within an attempt, and a later attempt starts at seq 1: anything else after `last` is a gap. */
export const follows = (event: Cursor, last: Cursor) =>
  event.attempt === last.attempt ? event.seq === last.seq + 1 : event.attempt > last.attempt && event.seq === 1
const eventAt = { attempt: z.number().int(), seq: z.number().int(), at: z.string() }
const chatEvent = z.discriminatedUnion('kind', [
  z.object({ ...eventAt, kind: z.literal('text.delta'), completion_id: z.string(), delta: z.string() }),
  z.object({ ...eventAt, kind: z.literal('text.interim'), text: z.string(), already_streamed: z.boolean() }),
  /** `text` is the reasoning streamed since the previous `reasoning` event, when the model exposes it. */
  z.object({
    ...eventAt,
    kind: z.literal('reasoning'),
    text: z.string().optional(),
    truncated: z.literal(true).optional(),
  }),
  z.object({
    ...eventAt,
    kind: z.literal('tool.started'),
    call_id: z.string(),
    name: z.string(),
    arguments: z.string(),
    truncated: z.literal(true).optional(),
  }),
  z.object({ ...eventAt, kind: z.literal('tool.completed'), call_id: z.string(), name: z.string() }),
  z.object({ ...eventAt, kind: z.literal('finished'), status: z.enum(terminalStatuses) }),
])
export type ChatEvent = z.infer<typeof chatEvent>

const toolCall = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('function'),
    id: z.string(),
    function: z.object({ name: z.string(), arguments: z.string() }),
  }),
  z.object({ type: z.literal('custom'), id: z.string(), custom: z.object({ name: z.string(), input: z.string() }) }),
])
const messageRecord = z.object({
  id: z.string(),
  session_id: z.string(),
  request_id: z.uuid().optional(),
  sequence: z.number().int(),
  message: z.object({
    role: z.enum(['developer', 'system', 'user', 'assistant', 'tool', 'function']),
    content: z.union([z.string(), z.array(z.record(z.string(), z.unknown()))]).nullish(),
    tool_calls: z.array(toolCall).optional(),
    tool_call_id: z.string().optional(),
    /** An assistant's refusal, shown as its text. */
    refusal: z.string().nullish(),
  }),
  /** Absent means `message`; the runtime writes `continuation` prompts and `failed_turn` notices. */
  kind: z.enum(['message', 'continuation', 'failed_turn']).optional(),
  reasoning: z.string().optional(),
  /** The session's scope. Earlier runtimes omit it, here and on every notification. */
  scope: sessionScope.optional(),
})
export type MessageRecord = z.infer<typeof messageRecord>

/** A `surface.event` or `surface.act` object. The frontend and AIDE define its keys between them. */
const surfaceData = z.record(z.string(), z.unknown())

const results = {
  'session.open': z.object({ session: aideSession }),
  'session.page': z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('stay') }),
    z.object({ kind: z.literal('offer'), target_session_id: z.string().nullable() }),
    z.object({ kind: z.literal('switched'), session: listedSession }),
  ]),
  'chat.send': z.object({ accepted: z.literal(true), session_id: z.string(), request_id: z.uuid() }),
  'chat.history': z.object({ items: z.array(messageRecord), next_cursor: z.string().nullable() }),
  'chat.events': z.object({ events: z.array(chatEvent), done: z.boolean() }),
  'chat.cancel': z.object({ requested: z.boolean() }),
  'state.get': z.discriminatedUnion('resource', [
    z.object({ resource: z.literal('sessions'), item: aideSession }),
    z.object({ resource: z.literal('requests'), item: chatRequest }),
  ]),
  'state.list': z.discriminatedUnion('resource', [
    listPage('sessions', listedSession),
    listPage('tasks', task),
    listPage('goals', goal),
  ]),
  'input.respond': z.object({ applied: z.boolean() }),
  'surface.event': z.object({ data: surfaceData }),
  'clarification.response': z.object({ applied: z.literal(true) }),
}
type Method = keyof typeof results
export type AideResult<M extends Method> = z.infer<(typeof results)[M]>

const notification = z.discriminatedUnion('method', [
  // `chat.chunk` only mirrors text deltas in OpenAI form; progress is read from `chat.event`, its push of every event.
  z.object({
    method: z.literal('chat.event'),
    params: z.object({
      session_id: z.string(),
      request_id: z.uuid(),
      event: chatEvent,
      scope: sessionScope.optional(),
    }),
  }),
  z.object({ method: z.literal('chat.message'), params: messageRecord }),
  z.object({
    method: z.literal('chat.finished'),
    params: z.object({
      session_id: z.string(),
      request_id: z.uuid(),
      revision: z.number().int().optional(),
      scope: sessionScope.optional(),
    }),
  }),
  // Relay-owned: the workspace backend connected or went away, so pushes may have been missed.
  z.object({ method: z.literal('aide.presence'), params: z.object({ present: z.boolean() }) }),
  z.object({
    method: z.literal('state.changed'),
    params: z.object({
      ...collection,
      previous_revision: z.number().int(),
      resource: z.string(),
      change: z.enum(['upsert', 'delete', 'invalidate']),
      id: z.string().optional(),
      item: z.unknown().optional(),
      scope: sessionScope.optional(),
    }),
  }),
])
export type AideNotification = z.infer<typeof notification>
const notificationMethods: ReadonlySet<string> = new Set(
  notification.options.map((option) => option.shape.method.value)
)
/** A session `state.changed` replaces the whole record; other resources and changes are not read here. */
export const changedSession = (params: Extract<AideNotification, { method: 'state.changed' }>['params']) =>
  params.resource === 'sessions' && params.change === 'upsert' ? aideSession.parse(params.item) : undefined

/** Work changes carry a complete record on upsert and its opaque ID on delete. */
export function changedWork(params: Extract<AideNotification, { method: 'state.changed' }>['params']) {
  const { resource, change, epoch, revision, previous_revision } = params
  if (resource !== 'tasks' && resource !== 'goals') return
  const at = { epoch, revision, previous_revision }
  if (change === 'invalidate') return { resource, change, ...at }
  if (change === 'delete') return { resource, change, ...at, id: z.string().parse(params.id) }
  return resource === 'tasks'
    ? { resource, change, ...at, item: task.parse(params.item) }
    : { resource, change, ...at, item: goal.parse(params.item) }
}

const binding = z.object({
  binding: z.object({ frontend_id: z.uuid(), version: z.literal('1.0.0'), max_message_bytes: z.number().int() }),
})
const errorReply = z.object({
  id: z.uuid().nullable(),
  error: z.object({
    code: z.number().int(),
    message: z.string(),
    data: z
      .object({
        code: z.string(),
        outcome: z.enum(['not_delivered', 'unknown']).optional(),
        retry_after_ms: z.number().int().optional(),
        reason: errorClass.nullish(),
        until: z.string().nullish(),
      })
      .optional(),
  }),
})
const successReply = z.object({ id: z.uuid(), result: z.unknown() })
const reverseRequest = z.object({ id: z.uuid(), method: z.string(), params: z.unknown() })

const policy = z.object({
  /** The frontend's key for the policy, unique across scopes. */
  name: z.string(),
  /** Where the policy plays. */
  scope: sessionScope,
  blob: z.object({ kind: z.literal('text'), text: z.string() }),
})
const policyVersion = z.object({ name: z.string(), version: z.number().int() })
/** The requests AIDE makes of the frontend that a host can answer, with each one's params and result. */
const reverseRequests = {
  'surface.act': {
    params: z.object({ scope: sessionScope, data: surfaceData }),
    result: z.object({ data: surfaceData }),
  },
  /** A question that holds no work. `accepted` means only that it was taken; answer with `clarification.response`. */
  'clarification.request': {
    params: z.object({ prompt: z.string(), scope: sessionScope, session_id: z.string().optional() }),
    result: z.object({ accepted: z.literal(true) }),
  },
  'policy.create': { params: policy, result: policyVersion },
  'policy.update': { params: policy, result: policyVersion },
}
type ReverseMethod = keyof typeof reverseRequests
export type AideRequestParams<M extends ReverseMethod> = z.infer<(typeof reverseRequests)[M]['params']>
export type AideRequestResult<M extends ReverseMethod> = z.infer<(typeof reverseRequests)[M]['result']>
/**
 * The host's answers to AIDE's requests, by method. Each handler receives the params and the request id, and returns
 * the result or throws a `RelayError` whose `kind` is the contract's refusal code (`forbidden`, `conflict`,
 * `not_found`, `unsupported`). A method without a handler is answered `unsupported`. These requests belong to one
 * connection: AIDE does not send them again after a reconnect.
 */
export type AideRequestHandlers = {
  [M in ReverseMethod]?: (
    params: AideRequestParams<M>,
    id: string
  ) => AideRequestResult<M> | Promise<AideRequestResult<M>>
}

type AdditionalRequests = Readonly<Record<string, (params: unknown, id: string) => Promise<unknown>>>

/** Register a relay-defined method independently of the SDK's built-in method set. */
export function defineAideRequest<P, R>(
  params: z.ZodType<P>,
  result: z.ZodType<R>,
  handle: (params: P, id: string) => R | Promise<R>
): AdditionalRequests[string] {
  return async (input, id) => {
    const read = params.safeParse(input)
    if (!read.success) throw new RelayError('invalid', 'Invalid request parameters')
    return result.parse(await handle(read.data, id))
  }
}

/** One relay connection. Its requests fail with `transport_unavailable` (outcome unknown) when it closes. */
class AideSocket {
  private readonly socket: AideWebSocket
  private readonly pending = new Map<string, { promise: Promise<unknown>; settle: (reply: unknown) => void }>()
  private bindingSeen = resolvers<void>()
  readonly bound = this.bindingSeen.promise
  /** The binding's frame limit: the relay closes the socket with 1009 on a larger frame. */
  private maxMessageBytes = 0
  private readonly ended = resolvers<RelayError>()
  readonly closed = this.ended.promise

  constructor(
    url: string,
    onNotification: (notification: AideNotification) => void,
    onRequest: AideRequestHandlers,
    additionalRequests: AdditionalRequests,
    createWebSocket: AideWebSocketFactory
  ) {
    this.socket = createWebSocket(url, 'aide.1.0.0')
    // Transport errors also close the socket; close owns rejection and recovery. Node transports require a listener.
    this.socket.addEventListener('error', () => {})
    let bound = false
    this.socket.addEventListener('message', (event) => {
      const frame: unknown = JSON.parse(z.string().parse(event.data))
      if (!bound) {
        this.maxMessageBytes = binding.parse(frame).binding.max_message_bytes
        bound = true
        this.bindingSeen.resolve()
        return
      }
      const parsed = z
        .object({ jsonrpc: z.literal('2.0') })
        .loose()
        .parse(frame)
      if ('method' in parsed && 'id' in parsed) {
        void this.answer(reverseRequest.parse(parsed), onRequest, additionalRequests)
      } else if ('method' in parsed) {
        // A method this client does not know is a hint it does not read.
        if (notificationMethods.has(z.object({ method: z.string() }).parse(parsed).method))
          onNotification(notification.parse(parsed))
      } else {
        const reply = 'error' in parsed ? errorReply.parse(parsed) : successReply.parse(parsed)
        // A null id answers a frame the relay could not read; nothing this client sent is unreadable.
        if (reply.id === null) throw new RelayError('invalid', `The relay refused a frame: ${JSON.stringify(reply)}`)
        this.pending.get(reply.id)?.settle(reply)
      }
    })
    this.socket.addEventListener('close', (event) => {
      const error = new RelayError(
        'transport_unavailable',
        'The connection to your workspace was lost. Your request has not been discarded.',
        event.code,
        { outcome: 'unknown' }
      )
      this.bindingSeen.reject(error)
      this.ended.resolve(error)
      for (const { settle } of this.pending.values()) settle(error)
    })
  }

  close() {
    this.socket.close(1000)
  }

  private send(frame: object) {
    const bytes = JSON.stringify(frame)
    if (new TextEncoder().encode(bytes).length > this.maxMessageBytes)
      throw new RelayError('too_large', 'Message too large. Shorten it and send again.')
    this.socket.send(bytes)
  }

  /**
   * Answers a request from AIDE with the host's handler for it. Browser control (`browser.snapshot`, `browser.act`),
   * a method without a handler, and params newer than this client are answered `unsupported`.
   */
  private async answer({ id, method, params }: z.infer<typeof reverseRequest>, handlers: AideRequestHandlers, additional: AdditionalRequests) {
    const refuse = (code: number, message: string, kind?: string) =>
      this.send({ jsonrpc: '2.0', id, error: { code, message, ...(kind && { data: { code: kind } }) } })
    const request = Object.hasOwn(reverseRequests, method) ? reverseRequests[method as ReverseMethod] : undefined
    const handler =
      request && (handlers[method as ReverseMethod] as ((params: unknown, id: string) => unknown) | undefined)
    const read = request?.params.safeParse(params)
    const extension = !request && Object.hasOwn(additional, method) ? additional[method] : undefined
    try {
      let result: unknown
      if (extension) result = await extension(params, id)
      else if (request && handler && read?.success) result = request.result.parse(await handler(read.data, id))
      else return refuse(-32000, 'This client does not handle this request.', 'unsupported')
      this.send({ jsonrpc: '2.0', id, result })
    } catch (error) {
      if (error instanceof RelayError) return refuse(-32000, error.message, error.kind)
      // A handler fault is the host's to see: AIDE hears only that the request failed.
      refuse(-32603, 'The client failed to handle this request.')
      throw error
    }
  }

  /** One delivery of a request. A second call with an id still on the wire shares its reply. */
  request(id: string, method: Method, params: object): Promise<unknown> {
    const existing = this.pending.get(id)
    if (existing) return existing.promise
    // A frame that cannot be sent (too large, socket error) throws here, before anything waits for its reply.
    this.send({ jsonrpc: '2.0', id, method, params })
    const reply = resolvers<unknown>()
    const timer = setTimeout(
      () =>
        settle(
          new RelayError('transport_unavailable', 'Your workspace did not answer in time.', undefined, {
            outcome: 'unknown',
          })
        ),
      requestTimeoutMs
    )
    const settle = (value: unknown) => {
      clearTimeout(timer)
      this.pending.delete(id)
      if (value instanceof RelayError) return reply.reject(value)
      const parsed = value as z.infer<typeof errorReply> | z.infer<typeof successReply>
      if ('result' in parsed) return reply.resolve(parsed.result)
      const { code, message, data } = parsed.error
      // Model work cannot start, so nothing was accepted: say why and until when; it is never retried blindly.
      if (data?.code === 'inference_unavailable')
        return reply.reject(
          new RelayError('inference_unavailable', inferenceUnavailableMessage(data.reason ?? null, data.until ?? null))
        )
      // -32600/-32601/-32602: the relay found the request outside the contract; it cannot succeed unchanged.
      reply.reject(new RelayError(data?.code ?? 'invalid', message, code, data))
    }
    // Replies arrive in later tasks, so registering after the send misses none.
    this.pending.set(id, { promise: reply.promise, settle })
    return reply.promise
  }
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    signal.throwIfAborted()
    const abort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, ms)
    signal.addEventListener('abort', abort, { once: true })
  })

/**
 * A chat's link to its workspace: one socket at a time, reopened with backoff after every close until `signal`
 * aborts. Requests wait for the current socket and are delivered again with their original id when an outcome is
 * unknown or the relay reports the workspace starting.
 */
export class AideLink {
  private ready = resolvers<AideSocket>()
  private skipWait: (() => void) | undefined

  constructor(
    private readonly prepareUrl: () => Promise<string>,
    private readonly signal: AbortSignal,
    private readonly handlers: {
      onNotification: (notification: AideNotification) => void
      /** A new socket is bound: everything this chat shows must be read again. */
      onBound: () => void
      onLost: (error: RelayError) => void
      /** The relay answered `gone`: the workspace was deleted. */
      onGone: () => void
      /** The refusal request `id` waits out before its next delivery; undefined once it is answered or refused. */
      onRetry: (id: string, refusal: RelayError | undefined) => void
      /** Answers to AIDE's own requests of this frontend; any left out are refused as `unsupported`. */
      onRequest?: AideRequestHandlers
      additionalRequests?: AdditionalRequests
    },
    private readonly createWebSocket: AideWebSocketFactory = (url, protocol) => new WebSocket(url, protocol)
  ) {
    signal.throwIfAborted()
    signal.addEventListener('abort', () => this.ready.reject(signal.reason), { once: true })
    // Closing the chat aborts the link; only callers still waiting for a socket hear of it.
    this.ready.promise.catch(() => {})
  }

  async run() {
    try {
      for (let delay = 1000; !this.signal.aborted; delay = Math.min(delay * 2, 30_000)) {
        const url = await this.prepareUrl()
        this.signal.throwIfAborted()
        const socket = new AideSocket(
          url,
          this.handlers.onNotification,
          this.handlers.onRequest ?? {},
          this.handlers.additionalRequests ?? {},
          this.createWebSocket
        )
        const close = () => socket.close()
        this.signal.addEventListener('abort', close, { once: true })
        const bound = await socket.bound.then(
          () => true,
          () => false
        )
        if (bound) {
          delay = 1000
          this.ready.resolve(socket)
          this.handlers.onBound()
        }
        const lost = await socket.closed
        this.signal.removeEventListener('abort', close)
        if (this.signal.aborted) return
        // Before the first binding, callers still wait on this promise across failed connection attempts.
        if (bound) {
          this.ready = resolvers<AideSocket>()
          this.ready.promise.catch(() => {})
        }
        this.handlers.onLost(lost)
        await new Promise<void>((resolve) => {
          const resume = () => {
            clearTimeout(timer)
            this.signal.removeEventListener('abort', resume)
            this.skipWait = undefined
            resolve()
          }
          const timer = setTimeout(resume, delay)
          this.skipWait = resume
          this.signal.addEventListener('abort', resume, { once: true })
          if (this.signal.aborted) resume()
        })
      }
    } catch (error) {
      this.ready.reject(error)
      throw error
    }
  }

  /** Reconnect now instead of after the current backoff. */
  reconnect() {
    this.skipWait?.()
  }

  /** `method` with `params`, under `id` on every delivery, until it is answered or refused. */
  async call<M extends Method>(
    method: M,
    params: object,
    id: string = crypto.randomUUID(),
    signal: AbortSignal = this.signal
  ): Promise<AideResult<M>> {
    let startedAt: number | undefined
    try {
      for (let attempt = 0, starting = 0; ;) {
        signal.throwIfAborted()
        const socket = await this.ready.promise
        signal.throwIfAborted()
        const reply = await socket.request(id, method, params).then(
          (result) => ({ result }),
          (error: RelayError) => ({ error })
        )
        signal.throwIfAborted()
        if ('result' in reply) return results[method].parse(reply.result) as AideResult<M>
        const { error } = reply
        if (error.kind === 'gone') {
          this.handlers.onGone()
          throw new RelayError(
            'workspace_retired',
            'This workspace was reset. Reload to open your current workspace.',
            410
          )
        }
        if (error.kind === 'paused') throw new RelayError('paused', `Your workspace is paused: ${error.message}`)
        if (error.kind === 'starting') {
          startedAt ??= Date.now()
          const left = startedAt + startingDeadlineMs - Date.now()
          if (++starting < startingAttempts && left > 0) {
            // The relay's interval, never shorter than `startingRetryMs` and that interval when it gives none; the last
            // wait ends at the deadline, where one more delivery is the final try.
            const { retry_after_ms } = startingDetail.parse(error.detail)
            this.handlers.onRetry(id, error)
            await sleep(Math.min(left, Math.max(startingRetryMs, retry_after_ms ?? startingRetryMs)), signal)
            continue
          }
        }
        // The same id again is safe whatever happened: the workspace answers a repeat with its original result.
        const retry = error.kind === 'transport_unavailable' || error.kind === 'unavailable'
        if (!retry || ++attempt >= deliveryAttempts) throw error
        this.handlers.onRetry(id, error)
        await sleep(Math.min(1000 * 2 ** attempt, 15_000), signal)
      }
    } finally {
      this.handlers.onRetry(id, undefined)
    }
  }
}

/** The `chat.send` params the host keeps until the workspace accepts them, in their delivery order. */
const savedSend = z.object({
  /** The `session.open` id of a chat that had no session when it was sent. */
  open: z.uuid().optional(),
  params: z.object({
    session_id: z.string().optional(),
    messages: z.tuple([z.custom<UserMessage>(isUserMessage)]),
    scope: sessionScope,
    context: z.record(z.string(), z.json()),
    instructions: z.string().max(64_000).optional(),
  }),
  /** The workspace refused these exact params; they are never sent again. */
  failed: z.object({ kind: z.string(), message: z.string() }).optional(),
})
export type SavedSend = z.infer<typeof savedSend>

/** Under the workspace's own prefix, so a reset forgets them with everything else kept for it. */
const outboxPrefix = (workspaceId: string) => `ide:${workspaceId}:aide-outbox:`

/** Sends kept in host storage by request id from before their first delivery until the workspace accepts them. */
export const outbox = {
  read(storage: PendingStorage, workspaceId: string, requestId: string) {
    const saved = storage.getItem(outboxPrefix(workspaceId) + requestId)
    return saved === null ? undefined : savedSend.parse(JSON.parse(saved))
  },
  write(storage: PendingStorage, workspaceId: string, requestId: string, send: SavedSend) {
    storage.setItem(outboxPrefix(workspaceId) + requestId, JSON.stringify(savedSend.parse(send)))
  },
  remove(storage: PendingStorage, workspaceId: string, requestId: string) {
    storage.removeItem(outboxPrefix(workspaceId) + requestId)
  },
  /** Unaccepted, unrefused sends to `sessionId`; with no session, the sends still waiting for their `session.open`. */
  pending(storage: PendingStorage, workspaceId: string, sessionId: string | undefined) {
    const prefix = outboxPrefix(workspaceId)
    const found: { requestId: string; send: SavedSend }[] = []
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index)!
      if (!key.startsWith(prefix)) continue
      const send = savedSend.parse(JSON.parse(storage.getItem(key)!))
      if (!send.failed && send.params.session_id === sessionId)
        found.push({ requestId: key.slice(prefix.length), send })
    }
    return found
  },
}
