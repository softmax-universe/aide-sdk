// Protect installation outside the source tree and stable request identity after a lost reply.
// The peer is a real WebSocket server with scripted AIDE responses, not a hosted workspace.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { once } from 'node:events'
import WebSocket, { WebSocketServer } from 'ws'

const customSocket = process.argv.includes('--custom-websocket')
// Ensure the injected transport works when no global WebSocket exists.
if (customSocket) delete globalThis.WebSocket

const root = new URL('../../', import.meta.url)
const scratch = mkdtempSync(join(tmpdir(), 'aide-installed-'))
const lifetime = new AbortController()
const deadline = setTimeout(() => lifetime.abort(new Error('System test exceeded 90 seconds')), 90_000)
let handshakes = 0
const server = new WebSocketServer({
  port: 0, host: '127.0.0.1', handleProtocols: () => 'aide.1.0.0',
  // A failed upgrade must recover without crashing a native client's process.
  verifyClient: () => ++handshakes > 1,
})
let running
try {
  const packed = JSON.parse(execFileSync('npm', ['pack', '--json', '--pack-destination', scratch], { cwd: root, encoding: 'utf8' }))
  writeFileSync(join(scratch, 'package.json'), JSON.stringify({ type: 'module', dependencies: {
    '@softmax-universe/aide': `file:${join(scratch, packed[0].filename)}`,
    '@types/node': '26.6.5',
  } }))
  execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--cache', '/tmp/aide-sdk-npm-cache'], {
    cwd: scratch, stdio: 'pipe',
  })
  writeFileSync(join(scratch, 'consumer.ts'), `
import { AideLink, type AideRequestHandlers, type AideWebSocketFactory, type Task, type UserMessage } from '@softmax-universe/aide'
const message: UserMessage = { role: 'user', content: 'Hello' }
// @ts-expect-error A user message cannot impersonate a system instruction.
const invalid: UserMessage = { role: 'system', content: 'No' }
declare const task: Task
type TaskDependency = NonNullable<typeof task.depends_on>[number]
const prerequisite: TaskDependency = 'example-coworld:T-2'
void prerequisite
const connection: typeof AideLink = AideLink
const createSocket: AideWebSocketFactory = (url, protocol) => new WebSocket(url, protocol)
const answers: AideRequestHandlers = {
  'policy.create': policy => ({ name: policy.name, version: policy.blob.text.length }),
  // @ts-expect-error Taking a question is answered with accepted, not with the answer.
  'clarification.request': question => ({ answer: question.prompt }),
}
void message; void invalid; void connection; void createSocket; void answers
`)
  execFileSync(new URL('../../node_modules/.bin/tsc', import.meta.url).pathname, [
    '--noEmit', '--strict', '--lib', 'ES2023', '--types', 'node', '--target', 'ES2022',
    '--module', 'ESNext', '--moduleResolution', 'bundler', 'consumer.ts',
  ], { cwd: scratch, stdio: 'pipe' })
  const { AideLink, RelayError, changedWork } = await import(pathToFileURL(join(scratch, 'node_modules/@softmax-universe/aide/dist/index.js')))
  const requests = []
  let bindings = 0
  const wakeAttempts = []
  let announcedAt
  let answeredAt
  let effects = 0
  const receipts = new Map()
  const reverseReply = Promise.withResolvers()
  const notification = Promise.withResolvers()
  const reverseId = crypto.randomUUID()
  const scope = { scope: 'coworld', coworld: 'example-coworld', league: 'example-league' }
  const addedFields = { future_data: { notes: ['unchanged'] } }
  const task = {
    id: 'urgent', scope_id: scope.coworld, goal_id: null, session_ids: ['session'],
    title: 'Review the result', description: '', summary: '', status: 'pending', outcome: null,
    waiting_on: { detail: 'Waiting for evidence', ...addedFields },
    priority: 'high', depends_on: ['older'], ...addedFields,
  }
  const goal = {
    id: 'goal', scope_id: scope.coworld, title: 'Try a new plan', description: '', end_state: '',
    status: 'active', summary: '', ...addedFields,
  }
  const workUpdates = { tasks: Promise.withResolvers(), goals: Promise.withResolvers() }
  const questionId = crypto.randomUUID()
  const policyId = crypto.randomUUID()
  const asked = Promise.withResolvers()
  const questionTaken = Promise.withResolvers()
  const policyRefused = Promise.withResolvers()
  server.on('connection', (socket, request) => {
    assert.equal(request.headers['x-aide-test-client'], customSocket ? 'native' : undefined)
    bindings++
    const send = frame => socket.send(JSON.stringify(frame))
    send({ binding: { frontend_id: crypto.randomUUID(), version: '1.0.0', max_message_bytes: 262144 } })
    send({ jsonrpc: '2.0', method: 'aide.presence', params: { present: true } })
    send({ jsonrpc: '2.0', id: reverseId, method: 'browser.snapshot', params: {} })
    // The first connection is closed under the client, so requests of the frontend go to the one that stays.
    if (bindings === 2) {
      send({ jsonrpc: '2.0', id: questionId, method: 'clarification.request', params: { prompt: 'Which league?', scope } })
      send({ jsonrpc: '2.0', id: policyId, method: 'policy.create', params: { name: 'collector', scope, blob: { kind: 'text', text: 'pass' } } })
    }
    socket.on('message', bytes => {
      const frame = JSON.parse(bytes.toString())
      if (frame.id === questionId) {
        assert.deepEqual(frame.result, { accepted: true })
        questionTaken.resolve()
        return
      }
      if (frame.id === policyId) {
        assert.deepEqual(frame.error, { code: -32000, message: 'Declined', data: { code: 'forbidden' } })
        policyRefused.resolve()
        return
      }
      if ('error' in frame) {
        assert.equal(frame.id, reverseId)
        assert.equal(frame.error.data.code, 'unsupported')
        reverseReply.resolve()
        return
      }
      assert.equal(frame.jsonrpc, '2.0')
      if (frame.method === 'chat.cancel') {
        send({ jsonrpc: '2.0', id: frame.id, error: { code: -32000, message: 'Owner paused the workspace', data: { code: 'paused' } } })
        return
      }
      if (frame.method === 'clarification.response') {
        assert.deepEqual(frame.params, { request_id: questionId, answer: 'The autumn league.', scope })
        send({ jsonrpc: '2.0', id: frame.id, result: { applied: true } })
        return
      }
      if (frame.method === 'state.list') {
        const { resource } = frame.params
        assert(['tasks', 'goals'].includes(resource))
        const item = resource === 'tasks' ? task : goal
        send({ jsonrpc: '2.0', id: frame.id, result: {
          resource, epoch: 'fixture', revision: 2, next_cursor: null, items: [item],
        } })
        send({ jsonrpc: '2.0', method: 'state.changed', params: {
          resource, epoch: 'fixture', previous_revision: 2, revision: 3, change: 'upsert', item,
        } })
        return
      }
      if (frame.method === 'surface.event') {
        wakeAttempts.push(frame)
        if (wakeAttempts.length === 1) {
          send({ jsonrpc: '2.0', id: frame.id, error: {
            code: -32000, message: 'Starting', data: { code: 'starting', retry_after_ms: 2000 },
          } })
          send({ jsonrpc: '2.0', method: 'aide.presence', params: { present: false } })
          setTimeout(() => {
            announcedAt = performance.now()
            send({ jsonrpc: '2.0', method: 'aide.presence', params: { present: true } })
          }, 250)
          return
        }
        answeredAt = performance.now()
        assert(announcedAt !== undefined, 'absence must not release a retry')
        send({ jsonrpc: '2.0', id: frame.id, result: { data: { seen: frame.params.data.kind } } })
        return
      }
      assert.equal(frame.method, 'chat.send')
      if (requests.length) assert.equal(frame.id, requests[0].id, 'Retry changed the request identity')
      requests.push(frame)
      if (!receipts.has(frame.id)) {
        effects++
        receipts.set(frame.id, { accepted: true, session_id: 'example-session', request_id: frame.id })
        // Commit, then lose the acknowledgement. A retry must recover this receipt.
        socket.close(1012, 'Restart')
        return
      }
      send({ jsonrpc: '2.0', id: frame.id, result: receipts.get(frame.id) })
    })
  })
  if (!server.address()) await once(server, 'listening')
  const link = new AideLink(async () => `ws://127.0.0.1:${server.address().port}`, lifetime.signal, {
    onNotification: event => {
      if (event.method === 'state.changed') {
        workUpdates[event.params.resource].resolve(changedWork(event.params))
      } else {
        notification.resolve(event)
      }
    },
    onBound: () => {}, onLost: () => {}, onGone: () => assert.fail('Workspace was not retired'), onRetry: () => {},
    onRequest: {
      'clarification.request': (params, id) => {
        asked.resolve({ params, id })
        return { accepted: true }
      },
      'policy.create': async () => {
        throw new RelayError('forbidden', 'Declined')
      },
    },
  }, customSocket ? (url, protocol) => new WebSocket(url, protocol, { headers: { 'x-aide-test-client': 'native' } }) : undefined)
  running = link.run()
  const id = crypto.randomUUID()
  const result = await link.call('chat.send', {
    session_id: 'example-session', messages: [{ role: 'user', content: 'Hello' }],
    scope: { scope: 'workspace', coworld: null, league: null }, context: {},
  }, id)
  assert.equal(result.request_id, id)
  assert.equal(effects, 1)
  assert.equal(bindings, 2)
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[0], requests[1], 'lost acknowledgement retries identical request bytes and identity')
  assert.deepEqual(await notification.promise, { method: 'aide.presence', params: { present: true } })
  await reverseReply.promise
  const question = await asked.promise
  assert.deepEqual(question, { params: { prompt: 'Which league?', scope }, id: questionId })
  await questionTaken.promise
  await policyRefused.promise
  assert.deepEqual(
    await link.call('clarification.response', { request_id: question.id, answer: 'The autumn league.', scope }),
    { applied: true })
  assert.deepEqual(await link.call('surface.event', { scope, data: { kind: 'panel.opened' } }), { data: { seen: 'panel.opened' } })
  assert.deepEqual(wakeAttempts[0], wakeAttempts[1], 'presence retries the original request')
  console.log('Backend announcement to next delivery:', Math.round(answeredAt - announcedAt), 'ms')
  assert(answeredAt - announcedAt < 1000, 'a newly bound backend releases the starting wait')
  // Model a newer relay which has validated fields unknown to this SDK.
  for (const [resource, item] of [['tasks', task], ['goals', goal]]) {
    const page = await link.call('state.list', { resource, scope_id: scope.coworld })
    assert.equal(page.resource, resource)
    assert.deepEqual(page.items, [item], `Preserve the entire ${resource} snapshot record`)
    assert.deepEqual(await workUpdates[resource].promise, {
      resource, epoch: 'fixture', previous_revision: 2, revision: 3, change: 'upsert', item,
    }, `Preserve the entire ${resource} upsert`)
  }
  await assert.rejects(link.call('chat.cancel', { request_id: id }), error => error instanceof RelayError && error.kind === 'paused')
  lifetime.abort()
  await running
  console.log(customSocket ? 'Injected ws:' : 'Native WebSocket:', 'PASS installed SDK: bind, notifications, unsupported reverse request, answered and refused reverse requests, surface event, lost-ack recovery, typed refusal, disconnect')
} finally {
  clearTimeout(deadline)
  lifetime.abort()
  await running
  for (const socket of server.clients) socket.terminate()
  await new Promise(resolve => server.close(resolve))
  rmSync(scratch, { recursive: true, force: true })
}
