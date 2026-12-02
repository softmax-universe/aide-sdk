// Protect installation outside the source tree and stable request identity after a lost reply.
// The peer is relay-peer.mjs: a real WebSocket server with scripted AIDE responses that validates every frame
// against the published contract. It is not a hosted workspace. The Rust client's tests run against it too.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import WebSocket from 'ws'
import { startRelayPeer } from './relay-peer.mjs'

const customSocket = process.argv.includes('--custom-websocket')
// Ensure the injected transport works when no global WebSocket exists.
if (customSocket) delete globalThis.WebSocket

const root = new URL('../../', import.meta.url)
const scratch = mkdtempSync(join(tmpdir(), 'aide-installed-'))
const lifetime = new AbortController()
const deadline = setTimeout(() => lifetime.abort(new Error('System test exceeded 90 seconds')), 90_000)
let running
let stopPeer = async () => {}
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
  const peer = await startRelayPeer()
  stopPeer = () => peer.close()
  const { scope, task, goal, state, asks } = peer
  const notification = Promise.withResolvers()
  const workUpdates = { tasks: Promise.withResolvers(), goals: Promise.withResolvers() }
  const asked = Promise.withResolvers()
  const link = new AideLink(async () => `ws://127.0.0.1:${peer.port}`, lifetime.signal, {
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
    context: {},
  }, id)
  assert.equal(result.request_id, id)
  assert.equal(state.effects, 1)
  assert.equal(state.bindings, 2)
  assert.equal(state.requests.length, 2)
  assert.deepEqual(state.requests[0], state.requests[1], 'lost acknowledgement retries identical request bytes and identity')
  for (const { testClient } of state.connections) assert.equal(testClient, customSocket ? 'native' : null)
  assert.deepEqual(await notification.promise, { method: 'aide.presence', params: { present: true } })
  await asks.snapshot.answered.promise
  const question = await asked.promise
  assert.deepEqual(question, { params: { prompt: 'Which league?', scope }, id: asks.question.id })
  await asks.question.answered.promise
  await asks.policy.answered.promise
  await asks.policyList.answered.promise
  assert.deepEqual(state.policyAnswers['policy.create'].error, { code: -32000, message: 'Declined', data: { code: 'forbidden' } })
  // This test gives the client no handler for the other two, so it refuses them itself.
  assert.equal(state.policyAnswers['policy.update'].error.data.code, 'unsupported')
  assert.equal(state.policyAnswers['policy.list'].error.data.code, 'unsupported')
  assert.deepEqual(
    await link.call('clarification.response', { request_id: question.id, answer: 'The autumn league.', scope }),
    { applied: true })
  assert.deepEqual(await link.call('surface.event', { scope, data: { kind: 'panel.opened' } }), { data: { seen: 'panel.opened' } })
  assert.deepEqual(state.wakeAttempts[0], state.wakeAttempts[1], 'presence retries the original request')
  console.log('Backend announcement to next delivery:', Math.round(state.answeredAt - state.announcedAt), 'ms')
  assert(state.answeredAt - state.announcedAt < 1000, 'a newly bound backend releases the starting wait')
  // Model a newer relay which has validated fields unknown to this SDK.
  for (const [resource, item] of [['tasks', task], ['goals', goal]]) {
    const page = await link.call('state.list', { resource, scope_id: scope.coworld })
    assert.equal(page.resource, resource)
    assert.deepEqual(page.items, [item], `Preserve the entire ${resource} snapshot record`)
    assert.deepEqual(await workUpdates[resource].promise, {
      resource, epoch: 'fixture', previous_revision: 2, revision: 3, change: 'upsert', item,
    }, `Preserve the entire ${resource} upsert`)
  }
  await assert.rejects(link.call('chat.cancel', { session_id: peer.sessionId, request_id: id }), error => error instanceof RelayError && error.kind === 'paused')
  lifetime.abort()
  await running
  console.log(customSocket ? 'Injected ws:' : 'Native WebSocket:', 'PASS installed SDK: bind, notifications, unsupported reverse request, answered and refused reverse requests, surface event, lost-ack recovery, typed refusal, disconnect')
} finally {
  clearTimeout(deadline)
  lifetime.abort()
  await running
  await stopPeer()
  rmSync(scratch, { recursive: true, force: true })
}
