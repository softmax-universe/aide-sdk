/**
 * A scripted AIDE relay that both SDKs' system tests connect to: a real WebSocket server, not a hosted workspace.
 *
 * Every frame a client sends is validated against the contract softmax.com publishes, and so is every frame this
 * peer sends, so neither a client nor this script can leave the contract unnoticed. A frame outside the contract,
 * or outside the script, throws: the process exits with the reason.
 *
 * This repository keeps no copy of the contract, so there is nothing to drift: the peer fetches it when it starts.
 * AIDE_CONTRACT names a file to read instead, for work alongside a contract that is not published yet.
 *
 * A client offers the `aide.1.0.0` subprotocol. It proves who it is in one of two ways, as on the
 * platform: with an `Authorization` header on the upgrade, or, having sent none, with a first frame
 * `{"auth": {"token": "..."}}`, after which the relay binds it. RELAY_PEER_REQUIRES_AUTH=1 makes a connection
 * without the header wait for that frame, for a client that can send no header; otherwise such a connection is
 * bound at once, as one behind the platform's gateway is.
 *
 * The script, in the order a client meets it:
 *  - the first handshake is refused; every later one is bound;
 *  - each binding announces the backend and asks for `browser.snapshot`, which a client refuses as `unsupported`;
 *  - the first `chat.send` is committed and its connection closed before the answer; the same id on the next
 *    connection gets the original receipt, then the cogent's reply as `chat.message` and `chat.finished`;
 *  - the second binding asks `clarification.request` (to be taken, then answered with `clarification.response`) and
 *    `policy.create`, `policy.update` and `policy.list` for a policy named `collector`. A client may hold
 *    policies or refuse them: the report carries each answer for the client's test to judge;
 *  - with RELAY_PEER_PULLS=1, for a client whose test answers pulls, the second binding then asks `surface.pull`
 *    twice: for rows 1 to 3 of the sensor `panel`, and for all of it, which is more than a message holds. The
 *    report carries both answers as `pullAnswers`. A contract that does not define `surface.pull` yet has none
 *    to ask: the peer's first line says `pulls: false` then, and the client's test says so in its output;
 *  - the first `surface.event` that is not a client guide is refused as `starting`, the backend goes away and comes
 *    back 250 ms later, and the request sent again is answered;
 *  - `state.list` of tasks or goals returns a record with fields newer than the contract, then pushes its upsert;
 *  - `chat.cancel` is refused as `paused`;
 *  - `chat.history` returns the user's message and the cogent's reply once the send is acknowledged;
 *  - `session.open`, `chat.events`, `state.get`, `task.cancel` and `input.respond` get fixed answers.
 *
 * Run as a program for a client in another language: it prints `{"port": n}`, serves until its standard input
 * ends, then prints the report as one JSON line.
 */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import Ajv from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
import { WebSocketServer } from 'ws'

const published = 'https://softmax.com/docs/static/aide/1.0.0/asyncapi.json'
const contract = JSON.parse(
  process.env.AIDE_CONTRACT
    ? readFileSync(process.env.AIDE_CONTRACT, 'utf8')
    : await fetch(published, { signal: AbortSignal.timeout(30_000) }).then(response => {
        assert(response.ok, `The published AIDE contract returned HTTP ${response.status}`)
        return response.text()
      })
)
assert.equal(contract.info.version, '1.0.0')
const ajv = addFormats(new Ajv({ strict: false, allErrors: true }))
ajv.addSchema({ components: { schemas: contract.components.schemas } }, 'aide')

/** `frame` is what the contract's schema `name` describes. */
function inContract(name, frame, sender) {
  const valid = ajv.getSchema(`aide#/components/schemas/${name}`)
  assert(valid, `The contract has no ${name}: ${sender} sent ${JSON.stringify(frame)}`)
  assert(valid(frame), `${sender} sent a frame outside ${name}: ${ajv.errorsText(valid.errors)}\n${JSON.stringify(frame)}`)
}
const schemaOf = (method, part) => method.replaceAll('.', '_') + part

export async function startRelayPeer() {
  const sessionId = 'example-session'
  const scope = { scope: 'coworld', coworld: 'example-coworld', league: 'example-league' }
  const session = {
    id: sessionId, parent_session_id: null, started_at: '2026-01-01T00:00:00Z', ended_at: null,
    active_request_ids: [], pending: [], scope, revision: 1, requests: [], source: 'user',
  }
  // A newer relay has validated fields this contract, and so either SDK, does not know. They must survive.
  const addedFields = { future_data: { notes: ['unchanged'] } }
  const task = {
    id: 'urgent', scope_id: scope.coworld, goal_id: null, session_ids: [sessionId],
    title: 'Review the result', description: '', summary: '', status: 'pending', outcome: null,
    waiting_on: { detail: 'Waiting for evidence', ...addedFields },
    priority: 'high', depends_on: ['older'], ...addedFields,
  }
  const goal = {
    id: 'goal', scope_id: scope.coworld, title: 'Try a new plan', description: '', end_state: '',
    status: 'active', summary: '', ...addedFields,
  }
  const asks = {
    snapshot: { id: crypto.randomUUID(), method: 'browser.snapshot', answered: Promise.withResolvers(), done: false },
    question: { id: crypto.randomUUID(), method: 'clarification.request', answered: Promise.withResolvers(), done: false },
    policy: { id: crypto.randomUUID(), method: 'policy.create', answered: Promise.withResolvers(), done: false },
    policyUpdate: { id: crypto.randomUUID(), method: 'policy.update', answered: Promise.withResolvers(), done: false },
    policyList: { id: crypto.randomUUID(), method: 'policy.list', answered: Promise.withResolvers(), done: false },
  }
  // Asked only of a client whose test says it answers pulls, so the other clients' scripts stay as they were.
  // The peer asks only what the contract it fetched defines, so it asks no pull of a contract without one.
  const pulls = process.env.RELAY_PEER_PULLS === '1' && Boolean(ajv.getSchema('aide#/components/schemas/surface_pullMessage'))
  if (pulls) {
    asks.pull = { id: crypto.randomUUID(), method: 'surface.pull', answered: Promise.withResolvers(), done: false }
    asks.pullAll = { id: crypto.randomUUID(), method: 'surface.pull', answered: Promise.withResolvers(), done: false }
  }
  const state = {
    handshakes: 0, bindings: 0, effects: 0,
    /** Every `chat.send` frame, in arrival order. */
    requests: [],
    /** The `surface.event` frames of the starting workspace: the refused one and its repeat. */
    wakeAttempts: [],
    /** What each bound connection asked for: `{ path, authorization, credential, testClient }`. */
    connections: [],
    announcedAt: undefined, answeredAt: undefined,
    /** The client's answer to each policy request, by method: `{ result }` or `{ error }`. */
    policyAnswers: {},
    /** The client's answer to each pull, by its name in `asks`: `{ result }` or `{ error }`. */
    pullAnswers: {},
  }
  const receipts = new Map()
  /** The session's message records, once the send is acknowledged. */
  const history = []
  const server = new WebSocketServer({
    port: 0, host: '127.0.0.1', handleProtocols: () => 'aide.1.0.0',
    // A failed upgrade must recover without crashing a native client's process. It is refused as a server fault:
    // 401 would mean the credential, which no client retries.
    verifyClient: (_, verdict) => verdict(++state.handshakes > 1, 503, 'Service Unavailable'),
  })

  server.on('connection', (socket, request) => {
    assert.equal(request.headers['sec-websocket-protocol'], 'aide.1.0.0', 'The client must offer the AIDE subprotocol')
    const header = request.headers.authorization ?? null
    if (header === null && process.env.RELAY_PEER_REQUIRES_AUTH === '1') {
      socket.once('message', bytes => {
        const frame = JSON.parse(bytes.toString())
        if (ajv.getSchema('aide#/components/schemas/frontendAuth')) inContract('frontendAuth', frame, 'The client')
        assert.deepEqual(Object.keys(frame), ['auth'], 'The first frame of a connection without credentials is auth')
        assert.deepEqual(Object.keys(frame.auth), ['token'])
        assert(typeof frame.auth.token === 'string' && frame.auth.token.length > 0)
        bind(`Bearer ${frame.auth.token}`, 'message')
      })
    } else {
      bind(header, header === null ? null : 'header')
    }

    function bind(authorization, credential) {
      state.bindings++
      state.connections.push({
        path: request.url, authorization,
        /** How the credential arrived: `header`, `message`, or null for none. */
        credential,
        testClient: request.headers['x-aide-test-client'] ?? null,
      })
      /** `schema` is the contract's name for the frame, or null for one deliberately newer than the contract. */
      const send = (schema, frame) => {
        if (schema) inContract(schema, frame, 'The scripted relay')
        socket.send(JSON.stringify(frame))
      }
      const notify = (method, params) => send(schemaOf(method, 'Message'), { jsonrpc: '2.0', method, params })
      const ask = ({ id, method }, params) => send(schemaOf(method, 'Message'), { jsonrpc: '2.0', id, method, params })
      const answer = ({ id, method }, result, schema = schemaOf(method, 'Reply')) =>
        send(schema, { jsonrpc: '2.0', id, result })
      const refuse = ({ id }, message, data) =>
        send('Error', { jsonrpc: '2.0', id, error: { code: -32000, message, data } })

      send('frontendBinding', { binding: { frontend_id: crypto.randomUUID(), version: '1.0.0', max_message_bytes: 1048576 } })
      notify('aide.presence', { present: true })
      ask(asks.snapshot, {})
      // The first connection is closed under the client, so requests of the frontend go to the one that stays.
      if (state.bindings === 2) {
        ask(asks.question, { prompt: 'Which league?', scope })
        ask(asks.policy, { name: 'collector', scope, blob: { kind: 'text', text: 'pass' } })
        ask(asks.policyUpdate, { name: 'collector', scope, blob: { kind: 'text', text: 'pass again' } })
        ask(asks.policyList, { scope })
        if (pulls) {
          ask(asks.pull, { scope, data: { sensor: 'panel', args: { rows: [1, 3] } } })
          ask(asks.pullAll, { scope, data: { sensor: 'panel', args: {} } })
        }
      }

      socket.on('message', bytes => {
        const frame = JSON.parse(bytes.toString())
        if (!('method' in frame)) {
          const asked = Object.values(asks).find(({ id }) => id === frame.id)
          assert(asked, `The client answered a request nobody made: ${JSON.stringify(frame)}`)
          inContract(schemaOf(asked.method, 'Reply'), frame, 'The client')
          if (asked === asks.snapshot) assert.equal(frame.error?.data?.code, 'unsupported')
          if (asked === asks.question) assert.deepEqual(frame.result, { accepted: true })
          if (asked.method.startsWith('policy.'))
            state.policyAnswers[asked.method] = 'error' in frame ? { error: frame.error } : { result: frame.result }
          if (asked.method === 'surface.pull') {
            const name = Object.keys(asks).find(key => asks[key] === asked)
            state.pullAnswers[name] = 'error' in frame ? { error: frame.error } : { result: frame.result }
          }
          asked.done = true
          asked.answered.resolve()
          return
        }
        inContract(schemaOf(frame.method, 'Message'), frame, 'The client')
        const { method, params } = frame
        switch (method) {
          case 'chat.send':
            if (state.requests.length) assert.equal(frame.id, state.requests[0].id, 'Retry changed the request identity')
            state.requests.push(frame)
            if (!receipts.has(frame.id)) {
              state.effects++
              receipts.set(frame.id, { accepted: true, session_id: sessionId, request_id: frame.id })
              // Commit, then lose the acknowledgement. A retry must recover this receipt.
              socket.close(1012, 'Restart')
              return
            }
            answer(frame, receipts.get(frame.id))
            // The user's message and the cogent's reply to it are now the session's history.
            if (!history.length) {
              const record = { session_id: sessionId, request_id: frame.id }
              history.push(
                { ...record, id: 'example-message', sequence: 1, message: params.messages[0] },
                { ...record, id: 'example-reply', sequence: 2, message: { role: 'assistant', content: 'Hello back.' } }
              )
            }
            notify('chat.message', history[1])
            return notify('chat.finished', { session_id: sessionId, request_id: frame.id, status: 'completed' })
          case 'chat.cancel':
            return refuse(frame, 'Owner paused the workspace', { code: 'paused' })
          case 'clarification.response':
            assert.deepEqual(params, { request_id: asks.question.id, answer: 'The autumn league.', scope })
            return answer(frame, { applied: true })
          case 'state.list': {
            const { resource } = params
            assert(['tasks', 'goals'].includes(resource), `The script lists tasks and goals, not ${resource}`)
            const item = resource === 'tasks' ? task : goal
            answer(frame, { resource, epoch: 'fixture', revision: 2, next_cursor: null, items: [item] }, null)
            return send(null, {
              jsonrpc: '2.0', method: 'state.changed',
              params: { resource, epoch: 'fixture', previous_revision: 2, revision: 3, change: 'upsert', item },
            })
          }
          case 'surface.event':
            if (params.data.kind === 'client_guide') return answer(frame, { data: { registered: true } })
            if (state.wakeAttempts.length < 2) state.wakeAttempts.push(frame)
            if (state.wakeAttempts.length === 1) {
              refuse(frame, 'Starting', { code: 'starting', retry_after_ms: 2000 })
              notify('aide.presence', { present: false })
              setTimeout(() => {
                state.announcedAt = performance.now()
                notify('aide.presence', { present: true })
              }, 250)
              return
            }
            assert(state.announcedAt !== undefined, 'absence must not release a retry')
            state.answeredAt ??= performance.now()
            return answer(frame, { data: { seen: params.data.kind } })
          case 'session.open':
            return answer(frame, { session })
          case 'chat.history':
            // Forward from a sequence, oldest first; otherwise the newest page, newest first.
            return answer(frame, {
              items: 'after_sequence' in params
                ? history.filter(record => record.sequence > params.after_sequence)
                : history.toReversed(),
              next_cursor: null,
            })
          case 'chat.events':
            return answer(frame, {
              session_id: params.session_id, request_id: params.request_id, events: [], next: params.after, done: true,
            })
          case 'state.get':
            assert.deepEqual([params.resource, params.id], ['sessions', sessionId])
            return answer(frame, { resource: 'sessions', epoch: 'fixture', revision: 2, item: session })
          case 'task.cancel':
            return answer(frame, { requested: true })
          case 'input.respond':
            return answer(frame, { applied: true })
          default:
            assert.fail(`The script has no answer to ${method}`)
        }
      })
    }
  })
  if (!server.address()) await once(server, 'listening')

  return {
    port: server.address().port,
    /** True when the peer asks pulls: RELAY_PEER_PULLS=1 and a contract that defines `surface.pull`. */
    pulls,
    sessionId, scope, task, goal, state, asks,
    report: () => ({
      handshakes: state.handshakes, bindings: state.bindings, effects: state.effects,
      requests: state.requests, wakeAttempts: state.wakeAttempts, connections: state.connections,
      policyAnswers: state.policyAnswers,
      ...(pulls && { pullAnswers: state.pullAnswers }),
      answered: Object.fromEntries(Object.entries(asks).map(([name, { done }]) => [name, done])),
    }),
    async close() {
      for (const socket of server.clients) socket.terminate()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const peer = await startRelayPeer()
  console.log(JSON.stringify({ port: peer.port, ...(process.env.RELAY_PEER_PULLS === '1' && { pulls: peer.pulls }) }))
  process.stdin.resume()
  await once(process.stdin, 'end')
  console.log(JSON.stringify(peer.report()))
  await peer.close()
}
