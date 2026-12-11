/**
 * A test peer for AIDE 2 clients: the relay and the cogent in one process, on a real WebSocket server on a
 * loopback port. It is not a workspace. It reads no contract and touches no network: PROTOCOL.md at the root of
 * this repository is what it implements, and README.md beside this file is how to use it.
 *
 * As a module: `startCogentPeer(options)` returns an object to drive a connected app with.
 * As a program: `node cogent-peer.mjs` prints `{"port":n}`, runs the default script against the app that connects,
 * prints `{"done":true,"ok":...}` when the script ends, and prints a report when its standard input ends.
 */
import { once } from 'node:events'
import { createServer } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { WebSocketServer } from 'ws'

export const subprotocol = 'aide.2'
/** The credential the default script takes. The test app's first connection sends another one. */
export const testCredential = 'test-credential'
const frontendPath = /\/v2\/workspaces\/[^/]+\/aide\/2\/frontend$/

/** What every client's test app registers, as its `hello` says it. Schemas are advice and are not compared. */
export const testRegistration = {
  app: { id: 'aide_test_app', name: 'AIDE test app', kind: 'test' },
  coworld: { id: 'cow_test', league: 'league_test' },
  guide: 'A test app. Its sensors and actuators exist to exercise an AIDE 2 client.',
  sensors: [
    { name: 'counter', description: 'A number the cogent sets with set_counter.', subscribe: { reports: 'state', min_interval_ms: 100 } },
    { name: 'clicks', description: 'One event for each click the cogent asks for with click.', subscribe: { reports: 'events', min_interval_ms: 100 } },
    { name: 'document', description: 'Some lines of a document.', pull: {} },
    { name: 'board', description: 'The size of a board, pushed; one row of it, pulled.', subscribe: { reports: 'state', min_interval_ms: 100 }, pull: {} },
    { name: 'chat_seen', description: 'The chat as this app has it.', pull: {} },
  ],
  actuators: [
    { name: 'echo', description: 'Returns its arguments.' },
    { name: 'refuse', description: 'Refuses with the kind asked for.' },
    { name: 'set_counter', description: 'Sets the counter.' },
    { name: 'click', description: 'Emits clicks.' },
    { name: 'say', description: 'Sends a chat message as the person.' },
    { name: 'cancel', description: 'Cancels the cogent\'s work as the person.' },
  ],
}

/** The steps of the default script, in order. */
export const defaultScriptSteps = [
  'auth_refused', 'handshake_refused', 'binding', 'hello_starting', 'hello', 'history_after_hello',
  'chat_send_lost_answer', 'history_catch_up', 'chat_message', 'history_after_gap', 'asks', 'chat_state',
  'chat_cancel', 'relay_unavailable', 'subscribe_below_minimum', 'subscribe_not_found', 'state_dedupe', 'event_batching',
  'event_overflow', 'unsubscribe', 'sensor_with_both', 'presence_returns', 'cogent_replaced', 'pull_with_arguments', 'act_success',
  'act_errors', 'act_repeated_id', 'unsupported', 'too_large',
]

export async function startCogentPeer(options = {}) {
  const scripted = options.script === 'default'
  if (options.script !== undefined && !scripted) throw new Error(`There is no script named ${options.script}.`)
  const {
    port = 0,
    token: expectedToken = scripted ? testCredential : undefined,
    authTimeoutMs = 2000,
    maxMessageBytes = 1048576,
    refuseHandshakes = scripted ? [2] : [],
    thread: threadId = 'thread_test',
    timeoutMs: defaultTimeoutMs = 5000,
  } = options
  let present = options.present ?? !scripted
  let absentAs = 'starting'
  let helloEpisode = options.helloEpisode
  const startedAt = performance.now()
  const now = () => Math.round(performance.now() - startedAt)

  const thread = { id: threadId, busy: false, messages: [] }
  /** The receipt of each `chat.send` id, so that a repeated id is the same request. */
  const receipts = new Map()
  const state = { handshakes: 0, refusedHandshakes: 0, effects: 0 }
  /** One record for each socket the peer accepted. `sockets` holds the socket of each, by index. */
  const connections = []
  const sockets = []
  /** Every frame an app sent after its credential: `{ connection, at, frame }`, plus what the peer made of it. */
  const received = []
  const waiters = []
  const bindings = []
  /** The resolvers of the peer's own requests, by id. */
  const asked = new Map()
  const refusals = []
  const losses = []

  const http = createServer((_, response) => response.writeHead(404).end())
  const server = new WebSocketServer({
    server: http,
    maxPayload: maxMessageBytes,
    handleProtocols: protocols => (protocols.has(subprotocol) ? subprotocol : false),
    verifyClient: ({ req }, verdict) => {
      if (!frontendPath.test(new URL(req.url, 'http://peer').pathname)) return verdict(false, 404, 'Not Found')
      // Exactly this one subprotocol: a list that holds it is refused too.
      if ((req.headers['sec-websocket-protocol'] ?? '').trim() !== subprotocol) return verdict(false, 400, 'Bad Request')
      // Refused as a server fault. A client recovers from it by connecting again.
      if (refuseHandshakes.includes(++state.handshakes)) {
        state.refusedHandshakes++
        return verdict(false, 503, 'Service Unavailable')
      }
      verdict(true)
    },
  })

  const current = () => connections.findLast(connection => connection.bound && connection.closeCode === null)
  const sendTo = (connection, frame) => sockets[connection.index].send(JSON.stringify(frame))
  /** The relay closes a socket. The record says so at once: whether the app echoes the Close frame is its own affair. */
  const closeWith = (connection, code, reason) => {
    connection.closeCode ??= code
    sockets[connection.index].close(code, reason)
  }
  const everyone = frame => {
    for (const connection of connections) if (connection.bound && connection.closeCode === null) sendTo(connection, frame)
  }
  /** Every frame has an id, a notification's included; the method alone says which it is. */
  const notifyAll = (method, params) => everyone({ jsonrpc: '2.0', id: crypto.randomUUID(), method, params })

  function record(connection, frame) {
    const entry = { connection: connection.index, at: now(), frame }
    received.push(entry)
    return entry
  }
  /** Hands a frame to the oldest wait it satisfies. */
  function offer(entry) {
    const index = waiters.findIndex(waiter => received.indexOf(entry) >= waiter.from && waiter.predicate(entry.frame, entry))
    if (index < 0) return
    entry.taken = true
    waiters.splice(index, 1)[0].resolve(entry)
  }
  function addMessage(role, text, extra = {}) {
    const message = { seq: thread.messages.length + 1, role, text, at: new Date().toISOString(), ...extra }
    thread.messages.push(message)
    return message
  }
  const take = (list, method) => {
    const index = list.findIndex(item => item.method === undefined || item.method === method)
    return index < 0 ? undefined : list.splice(index, 1)[0]
  }

  /** What the cogent does with an app's request. */
  function cogent(connection, { id, method, params = {} }, entry) {
    const lose = take(losses, method)
    const finish = (answer, then) => {
      // The work is done and the answer is lost with the connection: the outcome is unknown to the app.
      if (lose) return closeWith(connection, 1012, 'Restart')
      sendTo(connection, { jsonrpc: '2.0', id, ...answer })
      then?.()
    }
    const refuse = (kind, message) => finish({ error: { code: -32000, message, data: { code: kind } } })
    if (typeof params.thread === 'string' && params.thread !== thread.id) return refuse('not_found', 'No such thread.')
    switch (method) {
      case 'hello':
        if (typeof params.app?.id !== 'string') return refuse('invalid', 'A hello needs app.id.')
        connection.hello = params
        return finish({
          result: {
            chat: { thread: thread.id, last_seq: thread.messages.length, busy: thread.busy },
            ...(helloEpisode !== undefined && { episode: helloEpisode }),
          },
        })
      case 'chat.send': {
        if (receipts.has(id)) return finish({ result: receipts.get(id) })
        if (typeof params.text !== 'string') return refuse('invalid', 'A chat.send needs text.')
        const message = addMessage('user', params.text)
        receipts.set(id, { thread: thread.id, seq: message.seq })
        state.effects++
        entry.effect = true
        return finish({ result: receipts.get(id) }, () => notifyAll('chat.message', { thread: thread.id, message }))
      }
      case 'chat.history': {
        const after = params.after_seq ?? 0
        const limit = Math.min(params.limit ?? 200, 200)
        const later = thread.messages.filter(message => message.seq > after)
        return finish({ result: { thread: thread.id, messages: later.slice(0, limit), more: later.length > limit, busy: thread.busy } })
      }
      case 'chat.cancel': {
        const cancelled = thread.busy
        thread.busy = false
        return finish({ result: { cancelled } }, () => cancelled && notifyAll('chat.state', { thread: thread.id, busy: false }))
      }
      default:
        refuse('unsupported', `The cogent does not know the method ${method}.`)
    }
  }

  server.on('connection', (socket, request) => {
    const connection = {
      index: connections.length, path: request.url, testClient: request.headers['x-aide-test-client'] ?? null,
      /** The credential of the first frame, or null when there was none to read. */
      token: null, bound: false,
      /** The code the relay closed the socket with or, when the app closed it, the app's; null while it is open. */
      closeCode: null, hello: null,
    }
    connections.push(connection)
    sockets.push(socket)
    const mine = new Set()
    socket.on('close', code => {
      clearTimeout(silence)
      connection.closeCode ??= code
      for (const id of mine) asked.get(id)?.shift()?.reject(new Error(`The app's socket closed (${code}) before it answered.`))
    })
    // A frame over the limit is closed with 1009 by the socket library itself, which then reports 1006.
    socket.on('error', error => {
      if (error.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') connection.closeCode ??= 1009
    })
    // The relay closes with 1008 when the first frame is not a credential it takes, or does not come in time.
    const silence = setTimeout(() => closeWith(connection, 1008, 'No credential'), authTimeoutMs)
    socket.once('message', (bytes, isBinary) => {
      clearTimeout(silence)
      let first
      try {
        first = isBinary ? undefined : JSON.parse(bytes.toString())
      } catch {}
      const token = first?.auth?.token
      const wellFormed = isDeepStrictEqual(Object.keys(first ?? {}), ['auth']) && isDeepStrictEqual(Object.keys(first.auth ?? {}), ['token'])
      if (typeof token === 'string') connection.token = token
      if (!wellFormed || typeof token !== 'string' || !token || (expectedToken !== undefined && token !== expectedToken))
        return closeWith(connection, 1008, 'Credential refused')
      connection.bound = true
      socket.send(JSON.stringify({ binding: { frontend_id: crypto.randomUUID(), version: '2', max_message_bytes: maxMessageBytes } }))
      sendTo(connection, { jsonrpc: '2.0', id: crypto.randomUUID(), method: 'aide.presence', params: { present } })
      const waiting = bindings.find(binding => !binding.connection)
      if (waiting) waiting.resolve((waiting.connection = connection))
      else bindings.push({ connection })

      socket.on('message', (data, binary) => {
        // The relay closes on a binary frame, and drops a text frame that is not one JSON object.
        if (binary) return closeWith(connection, 1003, 'Binary frame')
        let frame
        try {
          frame = JSON.parse(data.toString())
        } catch {}
        if (typeof frame !== 'object' || frame === null || Array.isArray(frame)) {
          record(connection, { unreadable: data.toString() }).dropped = true
          return
        }
        const entry = record(connection, frame)
        if (!('method' in frame)) {
          // An answer to one of the peer's own requests.
          entry.taken = true
          const waiting = asked.get(frame.id)?.shift()
          if (waiting) waiting.resolve(frame)
          else entry.unasked = true
          return
        }
        // The relay refuses any frame while no cogent is connected, and here also when told to. It goes by the
        // frame's id alone; a frame with none cannot be refused, and is dropped.
        const refusal = take(refusals, frame.method) ?? (present ? undefined : { kind: absentAs, retryAfterMs: 2000 })
        if (refusal && 'id' in frame) {
          entry.refused = refusal.kind
          const data = { code: refusal.kind, ...(refusal.kind === 'starting' && { retry_after_ms: refusal.retryAfterMs }) }
          sendTo(connection, { jsonrpc: '2.0', id: frame.id, error: { code: -32000, message: `The workspace is ${refusal.kind}.`, data } })
        } else if (refusal) entry.dropped = true
        // The cogent goes by the method: `sense` is the one notification an app sends, and gets no answer.
        else if (frame.method !== 'sense') cogent(connection, frame, entry)
        offer(entry)
      })
      connection.request = (method, params, id, timeout) => {
        mine.add(id)
        return new Promise((resolve, reject) => {
          const settle = { resolve: frame => (clearTimeout(timer), resolve(frame)), reject: error => (clearTimeout(timer), reject(error)) }
          const timer = setTimeout(() => {
            const queue = asked.get(id) ?? []
            if (queue.includes(settle)) queue.splice(queue.indexOf(settle), 1)
            reject(new Error(`The app did not answer ${method} ${JSON.stringify(params)} within ${timeout} ms.`))
          }, timeout)
          asked.set(id, [...(asked.get(id) ?? []), settle])
          sendTo(connection, { jsonrpc: '2.0', id, method, params })
        })
      }
    })
  })
  http.listen(port, '127.0.0.1')
  await once(http, 'listening')

  /** Resolves with what `read` returns once that is not undefined, null or false. */
  async function until(read, { timeoutMs = defaultTimeoutMs, what = 'the condition' } = {}) {
    const deadline = performance.now() + timeoutMs
    for (;;) {
      const value = await read()
      if (value !== undefined && value !== null && value !== false) return value
      if (performance.now() > deadline) throw new Error(`Waited ${timeoutMs} ms for ${what}.`)
      await sleep(10)
    }
  }
  /** The oldest frame not yet handed out that `predicate(frame, entry)` accepts, now or when it arrives. */
  function waitFor(predicate, { timeoutMs = defaultTimeoutMs, what = 'a frame', from = 0 } = {}) {
    const found = received.find((entry, index) => index >= from && !entry.taken && predicate(entry.frame, entry))
    if (found) {
      found.taken = true
      return Promise.resolve(found)
    }
    return new Promise((resolve, reject) => {
      const waiter = { predicate, from, resolve: entry => (clearTimeout(timer), resolve(entry)) }
      const timer = setTimeout(() => {
        waiters.splice(waiters.indexOf(waiter), 1)
        reject(new Error(`Waited ${timeoutMs} ms for ${what}.`))
      }, timeoutMs)
      waiters.push(waiter)
    })
  }
  async function request(method, params = {}, { id = crypto.randomUUID(), timeoutMs = defaultTimeoutMs } = {}) {
    const connection = await until(current, { timeoutMs, what: 'a bound app' })
    return connection.request(method, params, id, timeoutMs)
  }
  const report = () => ({
    ok: steps.every(step => step.ok),
    steps: steps.map(step => ({ ...step })),
    handshakes: state.handshakes, refusedHandshakes: state.refusedHandshakes, effects: state.effects,
    connections: connections.map(({ request, ...connection }) => connection),
    thread: { id: thread.id, busy: thread.busy, messages: [...thread.messages] },
    received: received.map(({ taken, ...entry }) => entry),
  })
  const steps = scripted ? defaultScriptSteps.map(name => ({ name, ok: false, error: 'not run' })) : []

  const peer = {
    port: http.address().port,
    /** The address an app connects to. */
    url: (workspaceId = 'ws_test') => `ws://127.0.0.1:${http.address().port}/v2/workspaces/${workspaceId}/aide/2/frontend`,
    connections, received, thread, state,
    mark: () => received.length,
    until, waitFor, request,
    /** The next binding not yet handed out: its connection record. */
    bound({ timeoutMs = defaultTimeoutMs } = {}) {
      const ready = bindings.find(binding => !binding.taken && binding.connection)
      if (ready) return Promise.resolve(((ready.taken = true), ready.connection))
      return new Promise((resolve, reject) => {
        const binding = { taken: true, resolve: connection => (clearTimeout(timer), resolve(connection)) }
        const timer = setTimeout(() => {
          bindings.splice(bindings.indexOf(binding), 1)
          reject(new Error(`Waited ${timeoutMs} ms for an app to bind.`))
        }, timeoutMs)
        bindings.push(binding)
      })
    },
    hello: wait => waitFor(frame => frame.method === 'hello', { what: 'a hello', ...wait }),
    act: (actuator, args, wait) => request('act', { actuator, ...(args !== undefined && { args }) }, wait),
    pull: (sensor, args, wait) => request('pull', { sensor, ...(args !== undefined && { args }) }, wait),
    subscribe: (sensor, intervalMs, wait) => request('subscribe', { sensor, ...(intervalMs !== undefined && { interval_ms: intervalMs }) }, wait),
    unsubscribe: (sensor, wait) => request('unsubscribe', { sensor }, wait),
    /** A frame to the bound app that the peer expects no answer to. */
    notify(method, params = {}) {
      const connection = current()
      if (!connection) throw new Error('No app is bound.')
      sendTo(connection, { jsonrpc: '2.0', id: crypto.randomUUID(), method, params })
    },
    /** Every `sense` an app pushed for `sensor`, oldest first. */
    senses: sensor => received.filter(({ frame }) => frame.method === 'sense' && frame.params?.sensor === sensor),
    sense: (sensor, wait) => waitFor(frame => frame.method === 'sense' && frame.params?.sensor === sensor, { what: `a push of ${sensor}`, ...wait }),
    /** Adds a cogent message to the thread and, unless `push` is false, tells the bound apps. */
    say(text, { asks = false, push = true } = {}) {
      const message = addMessage('cogent', text, asks ? { asks: true } : {})
      if (push && present) notifyAll('chat.message', { thread: thread.id, message })
      return message
    },
    setChatState({ busy, activity, error }) {
      thread.busy = busy
      notifyAll('chat.state', { thread: thread.id, busy, ...(activity !== undefined && { activity }), ...(error !== undefined && { error }) })
    },
    /** The cogent leaves or arrives. While it is away the relay refuses every frame as `as`. */
    setPresent(value, { as = 'starting' } = {}) {
      absentAs = as
      if (present === value) return
      present = value
      notifyAll('aide.presence', { present })
    },
    /** Another cogent connection takes the workspace over: the relay announces the cogent again, with no absence between. */
    replaceCogent() {
      notifyAll('aide.presence', { present: true })
    },
    /** Closes the bound app's socket, as a relay that restarts does. */
    closeApp(code = 1012) {
      const connection = current()
      if (!connection) throw new Error('No app is bound.')
      closeWith(connection, code)
    },
    /** Sets the optional `episode` member sent in future `hello` answers. Call with no arguments to omit it. */
    setHelloEpisode(value) {
      helloEpisode = value
    },
    /** The relay refuses the app's next frame (of `method`, when given), though the cogent is there. */
    refuseNext: (kind = 'starting', { method, retryAfterMs = 2000 } = {}) => void refusals.push({ kind, method, retryAfterMs }),
    /** The cogent does the app's next request (of `method`, when given), and the socket closes before the answer. */
    loseNextAnswer: method => void losses.push({ method }),
    report,
    async close() {
      for (const socket of server.clients) socket.terminate()
      await new Promise(resolve => server.close(resolve))
      await new Promise(resolve => http.close(resolve))
    },
  }
  if (scripted) peer.scriptDone = runDefaultScript(peer, steps).then(report)
  return peer
}

/** The default script. It uses nothing but the peer's public interface. */
async function runDefaultScript(peer, steps) {
  const check = (condition, message) => {
    if (!condition) throw new Error(message)
  }
  const show = value => JSON.stringify(value)
  const kindOf = answer => answer.error?.data?.code
  const expectResult = (answer, result, what) =>
    check(isDeepStrictEqual(answer.result, result), `${what} answered ${show(answer.error ?? answer.result)}, not ${show(result)}`)
  const expectKind = (answer, kind, what) => {
    check(kindOf(answer) === kind, `${what} answered ${show(answer.error ?? answer.result)}, not the error ${kind}`)
    check(answer.error.code === -32000 && typeof answer.error.message === 'string' && answer.error.message.length > 0,
      `${what} answered an error that is not { code: -32000, message, data: { code } }: ${show(answer.error)}`)
  }
  /** The pushes of `sensor` since `from`, checked for what every subscription owes: its own connection, `seq` from 1, and the interval. */
  const pushes = (sensor, from, intervalMs) => {
    const list = peer.senses(sensor).slice(from)
    list.forEach((entry, index) => {
      check(entry.frame.params.seq === index + 1, `push ${index + 1} of ${sensor} has seq ${entry.frame.params.seq}`)
      check(typeof entry.frame.id === 'string' && entry.frame.id.length > 0, `push ${index + 1} of ${sensor} has no id: every frame carries one`)
      // Measured where it arrives, so with some room for the road.
      if (index) check(entry.at - list[index - 1].at >= intervalMs * 0.6,
        `two pushes of ${sensor} came ${entry.at - list[index - 1].at} ms apart, under the interval of ${intervalMs} ms`)
    })
    return list.map(entry => entry.frame.params)
  }
  const quiet = async (sensor, ms) => {
    const before = peer.senses(sensor).length
    await sleep(ms)
    check(peer.senses(sensor).length === before, `${sensor} was pushed with nothing new to report: ${show(peer.senses(sensor).at(-1)?.frame.params)}`)
  }
  /** Pulls `chat_seen` until the app's chat is what `expected` says. */
  const seen = async (expected, what) => {
    let last
    try {
      return await peer.until(async () => {
        last = await peer.pull('chat_seen')
        return last.result && expected(last.result.value)
      }, { what })
    } catch (error) {
      throw new Error(`${error.message} chat_seen last answered ${show(last?.error ?? last?.result)}`)
    }
  }
  const sameThread = value => isDeepStrictEqual(
    value.messages?.map(({ seq, role, text, asks }) => ({ seq, role, text, asks: asks === true })),
    peer.thread.messages.map(({ seq, role, text, asks }) => ({ seq, role, text, asks: asks === true })))
  /** Checks an events sensor's pushes: every event in order, and `dropped` counting exactly those missing. */
  const clicksIn = (list, after) => {
    let last = after
    let dropped = 0
    for (const params of list) {
      check(Array.isArray(params.events) && params.events.length > 0, `clicks was pushed without events: ${show(params)}`)
      check(Number.isInteger(params.dropped), `a push of clicks has no dropped count: ${show(params)}`)
      check(params.events[0].n - last - 1 === params.dropped, `a push of clicks starts at ${params.events[0].n} after ${last} and says dropped ${params.dropped}`)
      params.events.forEach((event, index) => check(event.n === params.events[0].n + index, `the events of a push are out of order: ${show(params.events)}`))
      last = params.events.at(-1).n
      dropped += params.dropped
    }
    return { last, dropped }
  }

  let clicks = 0
  let connection
  let firstHello
  let secondHello
  let mark
  let counterFrom
  let clicksFrom
  const script = {
    async auth_refused() {
      // What the relay did with the connection, not how the app's transport then ended it.
      const first = await peer.until(() => peer.connections[0]?.closeCode != null && peer.connections[0], { timeoutMs: 15_000, what: 'the first connection to be closed' })
      check(first.token !== testCredential, 'the first connection must carry a credential other than test-credential')
      check(first.closeCode === 1008 && !first.bound, `the first connection was closed with ${first.closeCode}`)
      await peer.until(() => peer.state.handshakes > 1, { timeoutMs: 15_000, what: 'the app to connect again after the refusal' })
      return { token: first.token, closeCode: first.closeCode }
    },
    async handshake_refused() {
      await peer.until(() => peer.state.refusedHandshakes === 1, { timeoutMs: 15_000, what: 'a second handshake, which is refused with 503' })
      connection = await peer.bound({ timeoutMs: 15_000 })
      return { handshakes: peer.state.handshakes }
    },
    async binding() {
      check(connection, 'no connection was bound')
      check(connection.token === testCredential, `the bound connection's credential is ${show(connection.token)}`)
      return { path: connection.path, connection: connection.index }
    },
    async hello_starting() {
      // No cogent is connected yet: the relay refuses the hello as starting, and the cogent arrives a little later.
      firstHello = await peer.hello()
      check(firstHello.refused === 'starting', 'the first hello was not refused as starting')
      check(peer.received.indexOf(firstHello) === peer.received.findIndex(entry => entry.connection === connection.index),
        'hello was not the first frame after the binding')
      await sleep(250)
      mark = peer.mark()
      const announcedAt = performance.now()
      peer.setPresent(true)
      // The relay said to wait 2000 ms: presence turning true must cut that short.
      secondHello = await peer.hello({ from: mark, timeoutMs: 1500 })
      return { ms: Math.round(performance.now() - announcedAt), sameId: secondHello.frame.id === firstHello.frame.id }
    },
    async hello() {
      check(secondHello, 'no hello reached the cogent')
      const { app, coworld, guide, sensors, actuators } = secondHello.frame.params
      check(app?.id === testRegistration.app.id, `app.id is ${show(app?.id)}`)
      check(isDeepStrictEqual(coworld, testRegistration.coworld), `coworld is ${show(coworld)}`)
      check(typeof guide === 'string' && guide.length > 0, 'there is no guide')
      for (const [kind, listed, wanted] of [['sensor', sensors, testRegistration.sensors], ['actuator', actuators, testRegistration.actuators]]) {
        check(Array.isArray(listed), `${kind}s is not a list`)
        check(isDeepStrictEqual(listed.map(item => item.name).sort(), wanted.map(item => item.name).sort()),
          `the ${kind}s are ${show(listed.map(item => item.name))}`)
        for (const item of listed) check(typeof item.description === 'string' && item.description.length > 0, `the ${kind} ${item.name} has no description`)
      }
      for (const wanted of testRegistration.sensors) {
        const sensor = sensors.find(item => item.name === wanted.name)
        check(isDeepStrictEqual(sensor.subscribe, wanted.subscribe), `the sensor ${wanted.name} has subscribe ${show(sensor.subscribe)}`)
        check((typeof sensor.pull === 'object' && sensor.pull !== null) === Boolean(wanted.pull), `the sensor ${wanted.name} has pull ${show(sensor.pull)}`)
      }
    },
    async history_after_hello() {
      const history = await peer.waitFor(frame => frame.method === 'chat.history', { from: mark, what: 'chat.history after the hello' })
      return { after_seq: history.frame.params?.after_seq ?? 0 }
    },
    async chat_send_lost_answer() {
      peer.loseNextAnswer('chat.send')
      mark = peer.mark()
      expectResult(await peer.act('say', { text: 'Hello' }), {}, 'act say')
      const first = await peer.waitFor(frame => frame.method === 'chat.send', { from: mark, what: 'the chat.send' })
      check(first.frame.params.text === 'Hello', `chat.send carried ${show(first.frame.params)}`)
      // The cogent has the message; the answer went down with the socket. It says more while the app is away.
      peer.say('Hello back.', { push: false })
      connection = await peer.bound({ timeoutMs: 15_000 })
      const again = await peer.waitFor(frame => frame.method === 'chat.send', { from: mark, what: 'the chat.send again' })
      check(again.connection === connection.index, 'the chat.send was not sent again on the new connection')
      check(isDeepStrictEqual(again.frame, first.frame), `the retry changed the request: ${show(first.frame)} then ${show(again.frame)}`)
      check(peer.state.effects === 1, `the message was taken ${peer.state.effects} times`)
      return { id: first.frame.id }
    },
    async history_catch_up() {
      const hello = await peer.hello({ from: mark })
      check(hello.connection === connection.index, 'no hello on the new connection')
      await peer.waitFor(frame => frame.method === 'chat.history', { from: peer.received.indexOf(hello), what: 'chat.history after the new hello' })
      await seen(sameThread, 'the app to have the message said while it was away')
    },
    async chat_message() {
      peer.say('One more.')
      await seen(sameThread, 'the app to have a pushed message')
    },
    async history_after_gap() {
      mark = peer.mark()
      const silent = peer.say('Not pushed.', { push: false })
      peer.say('After the gap.')
      const history = await peer.waitFor(frame => frame.method === 'chat.history', { from: mark, what: 'chat.history after a skipped seq' })
      check((history.frame.params?.after_seq ?? 0) < silent.seq, `chat.history asked after_seq ${history.frame.params.after_seq}, past the gap`)
      await seen(sameThread, 'the app to have the message it was not pushed')
    },
    async asks() {
      mark = peer.mark()
      peer.say('Which colour?', { asks: true })
      await peer.waitFor(frame => frame.method === 'chat.send' && frame.params?.text === 'answer: Which colour?', { from: mark, what: 'the answer to the question' })
      await seen(sameThread, 'the app to have the question and its answer')
    },
    async chat_state() {
      peer.setChatState({ busy: true, activity: 'Thinking' })
      await seen(value => value.busy === true && value.activity === 'Thinking', 'the app to show the cogent busy')
    },
    async chat_cancel() {
      mark = peer.mark()
      expectResult(await peer.act('cancel'), {}, 'act cancel')
      await peer.waitFor(frame => frame.method === 'chat.cancel', { from: mark, what: 'chat.cancel' })
      await seen(value => value.busy === false, 'the app to show the cogent idle')
    },
    async relay_unavailable() {
      // The relay could not find out whether the workspace may be used. The app sends the request again as it was.
      peer.refuseNext('unavailable', { method: 'chat.send' })
      mark = peer.mark()
      expectResult(await peer.act('say', { text: 'Again' }), {}, 'act say')
      const first = await peer.waitFor((frame, entry) => frame.method === 'chat.send' && entry.refused === 'unavailable', { from: mark, what: 'the chat.send' })
      const again = await peer.waitFor((frame, entry) => frame.method === 'chat.send' && !entry.refused, { from: mark, timeoutMs: 20_000, what: 'the chat.send again after unavailable' })
      check(isDeepStrictEqual(again.frame, first.frame), `the retry changed the request: ${show(first.frame)} then ${show(again.frame)}`)
      await seen(sameThread, 'the app to have the message it sent twice, once')
    },
    async subscribe_below_minimum() {
      const from = peer.senses('counter').length
      expectResult(await peer.subscribe('counter', 10), { interval_ms: 100 }, 'subscribe counter at 10 ms')
      await peer.until(() => peer.senses('counter').length > from, { what: 'the first push of counter' })
      check(isDeepStrictEqual(pushes('counter', from, 100)[0], { sensor: 'counter', seq: 1, value: { count: 0 } }),
        `the first push of counter was ${show(peer.senses('counter')[from].frame.params)}`)
      counterFrom = from
    },
    async subscribe_not_found() {
      expectKind(await peer.subscribe('nope', 100), 'not_found', 'subscribe to an unknown sensor')
      expectKind(await peer.subscribe('document', 100), 'not_found', 'subscribe to a sensor without subscribe')
    },
    async state_dedupe() {
      const from = counterFrom
      check(from !== undefined, 'counter is not subscribed')
      expectResult(await peer.act('set_counter', { count: 0 }), {}, 'act set_counter')
      await quiet('counter', 350)
      for (const count of [1, 2, 3]) expectResult(await peer.act('set_counter', { count }), {}, 'act set_counter')
      await peer.until(() => peer.senses('counter').at(-1).frame.params.value?.count === 3, { what: 'counter to be pushed at 3' })
      await quiet('counter', 250)
      const list = pushes('counter', from, 100)
      list.forEach((params, index) => index && check(!isDeepStrictEqual(params.value, list[index - 1].value), `counter was pushed twice with ${show(params.value)}`))
      expectResult(await peer.act('set_counter', { count: 3 }), {}, 'act set_counter')
      await quiet('counter', 350)
      return { pushes: list.map(params => params.value.count) }
    },
    async event_batching() {
      const from = peer.senses('clicks').length
      clicksFrom = from
      expectResult(await peer.subscribe('clicks', 300), { interval_ms: 300 }, 'subscribe clicks at 300 ms')
      await quiet('clicks', 200)
      expectResult(await peer.act('click', { times: 1 }), {}, 'act click')
      await peer.until(() => peer.senses('clicks').length > from, { what: 'the first push of clicks' })
      check(isDeepStrictEqual(peer.senses('clicks')[from].frame.params, { sensor: 'clicks', seq: 1, events: [{ n: 1 }], dropped: 0 }),
        `the first push of clicks was ${show(peer.senses('clicks')[from].frame.params)}`)
      // Within the interval of that push, so these five must wait and travel together.
      expectResult(await peer.act('click', { times: 5 }), {}, 'act click')
      clicks = 6
      await peer.until(() => peer.senses('clicks').at(-1).frame.params.events?.at(-1)?.n === clicks, { what: 'the clicks to be pushed' })
      const list = pushes('clicks', from, 300)
      const { dropped } = clicksIn(list, 0)
      check(dropped === 0, `clicks dropped ${dropped} events with room for them`)
      check(list.some(params => params.events.length > 1), 'no push of clicks held more than one event')
      return { pushes: list.map(params => params.events.length) }
    },
    async event_overflow() {
      check(clicks === 6, 'clicks is not subscribed')
      const before = peer.senses('clicks').length
      // Right after a push, so all twenty come within one interval, and the app holds eight.
      expectResult(await peer.act('click', { times: 20 }), {}, 'act click')
      clicks += 20
      await peer.until(() => peer.senses('clicks').at(-1).frame.params.events?.at(-1)?.n === clicks, { what: 'the newest click to be pushed' })
      const list = pushes('clicks', clicksFrom, 300).slice(before - clicksFrom)
      const { dropped } = clicksIn(list, 6)
      check(list.every(params => params.events.length <= 8), 'a push of clicks held more than the eight the app keeps')
      check(dropped > 0, 'clicks dropped nothing, though twenty events came within one interval and it keeps eight')
      return { pushes: list.map(params => ({ events: params.events.length, dropped: params.dropped })) }
    },
    async unsubscribe() {
      expectResult(await peer.unsubscribe('clicks'), {}, 'unsubscribe clicks')
      expectResult(await peer.act('click', { times: 1 }), {}, 'act click')
      clicks += 1
      await quiet('clicks', 500)
    },
    async sensor_with_both() {
      const from = peer.senses('board').length
      expectResult(await peer.subscribe('board', 100), { interval_ms: 100 }, 'subscribe board')
      await peer.until(() => peer.senses('board').length > from, { what: 'the first push of board' })
      check(isDeepStrictEqual(peer.senses('board')[from].frame.params, { sensor: 'board', seq: 1, value: { size: 3 } }),
        `the first push of board was ${show(peer.senses('board')[from].frame.params)}`)
      expectResult(await peer.pull('board', { row: 2 }), { value: { row: 2, cells: [2, 4, 6] } }, 'pull board row 2')
    },
    async cogent_replaced() {
      mark = peer.mark()
      peer.replaceCogent()
      const hello = await peer.hello({ from: mark, timeoutMs: 1500 })
      await peer.waitFor(frame => frame.method === 'chat.history', { from: peer.received.indexOf(hello), what: 'chat.history after the hello' })
      // The new connection has subscribed to nothing, so the subscription made to the one before it is gone.
      expectResult(await peer.act('set_counter', { count: 8 }), {}, 'act set_counter')
      await quiet('counter', 400)
    },
    async presence_returns() {
      peer.setPresent(false)
      await sleep(200)
      mark = peer.mark()
      const announcedAt = performance.now()
      peer.setPresent(true)
      const hello = await peer.hello({ from: mark, timeoutMs: 1500 })
      const ms = Math.round(performance.now() - announcedAt)
      await peer.waitFor(frame => frame.method === 'chat.history', { from: peer.received.indexOf(hello), what: 'chat.history after the hello' })
      // Presence turning false ended every subscription, and nothing has subscribed again.
      expectResult(await peer.act('set_counter', { count: 7 }), {}, 'act set_counter')
      await quiet('counter', 400)
      const from = peer.senses('counter').length
      expectResult(await peer.subscribe('counter', 100), { interval_ms: 100 }, 'subscribe counter again')
      await peer.until(() => peer.senses('counter').length > from, { what: 'the first push of counter, subscribed again' })
      check(isDeepStrictEqual(peer.senses('counter')[from].frame.params, { sensor: 'counter', seq: 1, value: { count: 7 } }),
        `the first push of the new subscription was ${show(peer.senses('counter')[from].frame.params)}`)
      return { ms }
    },
    async pull_with_arguments() {
      expectResult(await peer.pull('document', { from: 2, to: 4 }), { value: { lines: ['line 2', 'line 3', 'line 4'] } }, 'pull document 2 to 4')
      expectKind(await peer.pull('document', { from: 'x', to: 4 }), 'invalid', 'pull document with a bad argument')
      expectKind(await peer.pull('nope'), 'not_found', 'pull of an unknown sensor')
      expectKind(await peer.pull('counter'), 'not_found', 'pull of a sensor without pull')
    },
    async act_success() {
      const args = { text: 'héllo', nested: { list: [1, true, null, 'x'] } }
      expectResult(await peer.act('echo', args), { result: args }, 'act echo')
    },
    async act_errors() {
      for (const kind of ['invalid', 'failed', 'forbidden', 'busy', 'not_found']) {
        const answer = await peer.act('refuse', { kind })
        expectKind(answer, kind, `act refuse ${kind}`)
        if (kind === 'busy') check(answer.error.data.retry_after_ms === 500, `busy carried ${show(answer.error.data)}`)
      }
      expectKind(await peer.act('nope', {}), 'not_found', 'act of an unknown actuator')
    },
    async act_repeated_id() {
      const from = peer.senses('clicks').length
      expectResult(await peer.subscribe('clicks', 100), { interval_ms: 100 }, 'subscribe clicks again')
      const id = crypto.randomUUID()
      const first = await peer.act('click', { times: 1 }, { id })
      const again = await peer.act('click', { times: 1 }, { id })
      check(isDeepStrictEqual(again, first), `the same id was answered ${show(first)} and then ${show(again)}`)
      clicks += 1
      await peer.until(() => peer.senses('clicks').length > from, { what: 'the click to be pushed' })
      await quiet('clicks', 400)
      const events = peer.senses('clicks').slice(from).flatMap(entry => entry.frame.params.events)
      check(events.filter(event => event.n >= clicks).length === 1 && events.at(-1).n === clicks,
        `one act, sent twice under one id, made the events ${show(events)}`)
    },
    async unsupported() {
      expectKind(await peer.request('frobnicate', { how: 'gently' }), 'unsupported', 'a request with an unknown method')
      // A method the app does not know is taken for a request, whatever the cogent meant: it is answered
      // `unsupported`, and the connection goes on.
      const mark = peer.received.length
      peer.notify('frobnicated', { how: 'gently' })
      await peer.until(() => peer.received.slice(mark).some(({ frame, unasked }) => unasked && frame.error?.data?.code === 'unsupported'),
        { what: 'unsupported for an unknown method the peer sent as a notification' })
      expectResult(await peer.act('echo', { still: 'here' }), { result: { still: 'here' } }, 'act echo after an unknown method')
    },
    async too_large() {
      // A hundred thousand lines are more than the 1048576 bytes of one frame.
      expectKind(await peer.pull('document', { from: 1, to: 100_000 }), 'too_large', 'a pull whose answer is over the frame limit')
      expectResult(await peer.act('echo', { still: 'here' }), { result: { still: 'here' } }, 'act echo after the refused answer')
    },
  }

  for (const step of steps) {
    try {
      const detail = await script[step.name]()
      step.ok = true
      delete step.error
      if (detail !== undefined) step.detail = detail
    } catch (error) {
      step.error = error.message
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const number = name => (process.env[name] === undefined ? undefined : Number(process.env[name]))
  const script = process.env.PEER_SCRIPT ?? 'default'
  const peer = await startCogentPeer({
    script: script === 'none' ? undefined : script,
    port: number('PEER_PORT'), authTimeoutMs: number('PEER_AUTH_TIMEOUT_MS'), timeoutMs: number('PEER_TIMEOUT_MS'),
    token: process.env.PEER_TOKEN,
  })
  console.log(JSON.stringify({ port: peer.port }))
  peer.scriptDone?.then(report => console.log(JSON.stringify({ done: true, ok: report.ok })))
  process.stdin.resume()
  await once(process.stdin, 'end')
  const report = peer.report()
  await peer.close()
  process.stdout.write(JSON.stringify(report) + '\n', () => process.exit(report.ok ? 0 : 1))
}
