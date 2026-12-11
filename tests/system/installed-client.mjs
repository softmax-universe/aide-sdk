// The package as an app gets it: packed, installed outside this checkout, typechecked without DOM libraries, and
// run against cogent-peer.mjs, which plays the relay and the cogent on a loopback socket. The peer is not a
// workspace: this does not establish hosted authentication or model work.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import WebSocket from 'ws'
import { startCogentPeer } from './cogent-peer.mjs'
import { startTestApp } from './test-app.mjs'

const customSocket = process.argv.includes('--custom-websocket')
// Ensure the injected transport works when no global WebSocket exists.
if (customSocket) delete globalThis.WebSocket
const createWebSocket = customSocket
  ? (url, protocol) => new WebSocket(url, protocol, { headers: { 'x-aide-test-client': 'injected' } })
  : undefined

const root = new URL('../../', import.meta.url)
const scratch = mkdtempSync(join(tmpdir(), 'aide-installed-'))
const lifetime = new AbortController()
let stage = 'packing and installing'
// A wait that never ends must not hold a build: say where it stood and leave.
const deadline = setTimeout(() => {
  console.error(`System test exceeded 120 seconds while ${stage}`)
  process.exit(1)
}, 120_000)
const cleanups = []
/** A peer, and an app on it when `app` is not false, both ended with the test. */
async function scene(sdk, peerOptions, appOptions) {
  const peer = await startCogentPeer(peerOptions)
  cleanups.push(() => peer.close())
  if (appOptions === false) return { peer }
  const life = new AbortController()
  lifetime.signal.addEventListener('abort', () => life.abort(lifetime.signal.reason))
  const aide = startTestApp(sdk, { url: peer.url(), signal: life.signal, createWebSocket, credential: () => 'test-credential', ...appOptions })
  cleanups.push(async () => {
    life.abort()
    await aide.closed
  })
  return { peer, aide, life }
}
const kind = answer => answer.error?.data?.code

try {
  // Each of npm and tsc is given a time limit: while one runs, nothing else here does, the deadline included.
  const packed = JSON.parse(execFileSync('npm', ['pack', '--json', '--pack-destination', scratch], { cwd: root, encoding: 'utf8', timeout: 120_000 }))
  writeFileSync(join(scratch, 'package.json'), JSON.stringify({ type: 'module', dependencies: {
    '@softmax-universe/aide': `file:${join(scratch, packed[0].filename)}`,
    '@types/node': '26.6.5',
  } }))
  execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--cache', '/tmp/aide-sdk-npm-cache'], {
    cwd: scratch, stdio: 'pipe', timeout: 120_000,
  })
  writeFileSync(join(scratch, 'consumer.ts'), `
import {
  connectAide, AideError, AideWorkspaceClient,
  type Aide, type AideConnection, type AideEpisode, type AideMessage, type AideWebSocketFactory, type PendingStorage,
} from '@softmax-universe/aide'
declare const storage: PendingStorage
const lifetime = new AbortController()
const createSocket: AideWebSocketFactory = (url, protocol) => new WebSocket(url, protocol)
const aide: Aide = connectAide({
  prepareUrl: () => 'ws://127.0.0.1:9',
  credential: async () => 'a credential',
  app: { id: 'consumer' },
  signal: lifetime.signal,
  createWebSocket: createSocket,
  outbox: { storage, workspaceId: 'workspace' },
})
const volume = aide.sensor({
  name: 'volume',
  description: 'The master volume.',
  subscribe: { reports: 'state', minIntervalMs: 250, read: () => ({ level: 0.5 }) },
  pull: { read: (args: { channel: number }) => args.channel },
})
volume.changed()
aide.sensor({ name: 'edits', description: 'Each edit.', subscribe: { reports: 'events', minIntervalMs: 250 } }).emit({ edit: 1 })
// @ts-expect-error A state sensor says how to read it.
aide.sensor({ name: 'unread', description: 'No reading.', subscribe: { reports: 'state', minIntervalMs: 250 } })
aide.actuator({
  name: 'set_volume',
  description: 'Sets the master volume.',
  args: { type: 'object', properties: { level: { type: 'number', minimum: 0, maximum: 1, multipleOf: 0.01 } } },
  run(args: { level: number }) {
    if (!(args.level >= 0 && args.level <= 1)) throw new AideError('invalid', 'level is between 0 and 1.')
    return { level: args.level }
  },
})
// @ts-expect-error An app has an id.
connectAide({ prepareUrl: () => '', credential: () => '', app: {}, signal: lifetime.signal })
// @ts-expect-error A connection has a credential.
connectAide({ prepareUrl: () => '', app: { id: 'consumer' }, signal: lifetime.signal })
const shown: AideConnection['socket'] = aide.connection.socket
const episode: AideEpisode | undefined = aide.connection.episode
const texts: string[] = aide.chat.messages.map((message: AideMessage) => message.text)
const sent: Promise<{ thread: string; seq: number }> = aide.chat.send('Hello', { screen: 'mixer' })
const stopped: Promise<boolean> = aide.chat.cancel()
const more: Promise<boolean> = aide.chat.earlier()
const viaWorkspace: Aide = new AideWorkspaceClient({ baseUrl: '/api' }).connect('workspace', 'https://site.example', {
  credential: () => 'a credential', app: { id: 'consumer' }, signal: lifetime.signal,
})
void shown; void episode; void texts; void sent; void stopped; void more; void viaWorkspace
`)
  execFileSync(new URL('../../node_modules/.bin/tsc', import.meta.url).pathname, [
    '--noEmit', '--strict', '--lib', 'ES2023', '--types', 'node', '--target', 'ES2022',
    '--module', 'ESNext', '--moduleResolution', 'bundler', 'consumer.ts',
  ], { cwd: scratch, stdio: 'pipe', timeout: 120_000 })
  const sdk = await import(pathToFileURL(join(scratch, 'node_modules/@softmax-universe/aide/dist/index.js')))
  const { AideError } = sdk

  // The default script, against the conventional test app: every part of the protocol, as any client's test runs it.
  stage = 'running the default script'
  {
    const { peer, aide } = await scene(sdk, { script: 'default' }, { credential: undefined })
    const shown = []
    aide.onConnection(connection => shown.push(connection))
    const report = await peer.scriptDone
    for (const step of report.steps) if (!step.ok) console.error('FAILED', step.name, step.error)
    assert.deepEqual(report.steps.filter(step => !step.ok).map(step => step.name), [], 'every step of the default script passes')
    assert.equal(report.ok, true)
    // What the app ended with is what the cogent has.
    assert.equal(aide.chat.thread, report.thread.id)
    assert.deepEqual(
      aide.chat.messages.map(({ seq, role, text, asks }) => ({ seq, role, text, asks })),
      report.thread.messages.map(({ seq, role, text, asks }) => ({ seq, role, text, asks })))
    assert.deepEqual(aide.chat.pending, [])
    assert.equal(report.effects, 3, 'three messages were sent, and neither retry made another')
    // A host could have shown each of these.
    assert(shown.some(connection => connection.error?.kind === 'unauthorized'), 'the refused credential was shown')
    assert(shown.some(connection => connection.socket === 'bound' && connection.workspace === 'starting'), 'the starting workspace was shown')
    assert.deepEqual(aide.connection, { socket: 'bound', present: true, ready: true })
    for (const { testClient } of report.connections) assert.equal(testClient, customSocket ? 'injected' : null)
  }

  // The outbox: a message sent while the workspace sleeps outlives the page and is delivered by the next one, under
  // the id it had. An entry 0.4 left for AIDE 1.0.0 is neither sent nor touched.
  stage = 'checking the outbox'
  {
    const items = new Map()
    const storage = {
      getItem: key => items.get(key) ?? null, setItem: (key, value) => void items.set(key, value),
      removeItem: key => void items.delete(key), key: index => [...items.keys()][index] ?? null,
      get length() { return items.size },
    }
    const old = `ide:ws_test:aide-outbox:${crypto.randomUUID()}`
    const oldValue = JSON.stringify({ params: { session_id: 'session', messages: [{ role: 'user', content: 'From 0.4' }], context: {} } })
    storage.setItem(old, oldValue)
    const outbox = { storage, workspaceId: 'ws_test' }
    const first = await scene(sdk, { present: false }, { outbox })
    const sent = first.aide.chat.send('Kept', { screen: 'editor' })
    const refused = await first.peer.waitFor(frame => frame.method === 'chat.send')
    assert.equal(refused.refused, 'starting')
    assert.deepEqual(first.aide.chat.pending.map(({ text, error }) => ({ text, error })), [{ text: 'Kept', error: undefined }])
    await first.peer.until(() => first.aide.connection.workspace === 'starting', { what: 'the app to show the workspace starting' })
    first.life.abort()
    await first.aide.closed
    await assert.rejects(sent)
    assert.deepEqual([...items.keys()].sort(), [old, `ide:ws_test:aide2-outbox:${refused.frame.id}`].sort())

    const life = new AbortController()
    const second = startTestApp(sdk, { url: first.peer.url(), signal: life.signal, createWebSocket, credential: () => 'test-credential', outbox })
    cleanups.push(async () => (life.abort(), await second.closed))
    assert.deepEqual(second.chat.pending.map(({ id, text }) => ({ id, text })), [{ id: refused.frame.id, text: 'Kept' }])
    // The stored message, sent to a sleeping workspace, is what wakes it.
    await first.peer.waitFor((frame, entry) => frame.method === 'chat.send' && entry.connection === 1 && entry.refused === 'starting')
    first.peer.setPresent(true)
    const taken = await first.peer.waitFor((frame, entry) => frame.method === 'chat.send' && entry.effect)
    assert.deepEqual(taken.frame, refused.frame, 'the next run sends the stored message under its id')
    assert.deepEqual(taken.frame.params, { text: 'Kept', context: { screen: 'editor' } })
    await first.peer.until(() => second.chat.pending.length === 0)
    assert.deepEqual([...items.entries()], [[old, oldValue]])
    assert.deepEqual(first.peer.thread.messages.map(message => message.text), ['Kept'])
    assert.deepEqual(second.chat.messages.map(message => message.text), ['Kept'])
  }

  // A long thread: its first read takes the newest 200 messages, earlier() the page before the oldest held, and a
  // later hello only what was said since.
  stage = 'checking the first read of a long thread'
  {
    const { peer } = await scene(sdk, {}, false)
    for (let n = 1; n <= 450; n++) peer.say(`Message ${n}`, { push: false })
    const life = new AbortController()
    const aide = startTestApp(sdk, { url: peer.url(), signal: life.signal, createWebSocket, credential: () => 'test-credential' })
    cleanups.push(async () => (life.abort(), await aide.closed))
    const heard = []
    aide.chat.onMessage(message => heard.push(message.seq))
    const histories = () => peer.received.filter(({ frame }) => frame.method === 'chat.history').map(({ frame }) => frame.params)
    const seqs = () => aide.chat.messages.map(message => message.seq)
    const range = (from, to) => Array.from({ length: to - from + 1 }, (_, index) => from + index)
    await peer.until(() => aide.chat.messages.length > 0, { what: 'the app to have read the thread' })
    assert.deepEqual(histories(), [{ after_seq: 250 }])
    assert.deepEqual(seqs(), range(251, 450))
    assert.equal(await aide.chat.earlier(), true)
    assert.deepEqual(seqs(), range(51, 450))
    assert.equal(await aide.chat.earlier(), false)
    assert.deepEqual(aide.chat.messages, peer.thread.messages)
    assert.deepEqual(histories().slice(1), [{ after_seq: 50, limit: 200 }, { after_seq: 0, limit: 50 }])
    // With the first message held there is nothing to ask for.
    assert.equal(await aide.chat.earlier(), false)
    assert.equal(histories().length, 3)
    assert.deepEqual(heard, range(251, 450), 'onMessage is for messages that join the end')

    peer.setPresent(false)
    peer.say('While the cogent was away.', { push: false })
    const mark = peer.mark()
    peer.setPresent(true)
    const later = await peer.waitFor(frame => frame.method === 'chat.history', { from: mark, what: 'chat.history after the later hello' })
    assert.deepEqual(later.frame.params, { after_seq: 450 })
    await peer.until(() => aide.chat.messages.length === 451, { what: 'the app to have the message said since' })
    assert.deepEqual(heard, range(251, 451))
  }

  // What the conventional script leaves to each client: its own limits, refusals and registration changes.
  stage = 'checking limits, refusals and registration changes'
  {
    const { peer, aide } = await scene(sdk, { maxMessageBytes: 16_384 })
    await peer.hello()
    await peer.until(() => aide.connection.ready)

    // A frame over the binding's limit never leaves.
    const before = peer.mark()
    await assert.rejects(aide.chat.send('x'.repeat(20_000)), error => error instanceof AideError && error.kind === 'too_large')
    assert.equal(aide.chat.pending[0].error.kind, 'too_large')
    aide.chat.discard(aide.chat.pending[0].id)
    assert.deepEqual(aide.chat.pending, [])
    assert.equal(kind(await peer.pull('document', { from: 1, to: 2000 })), 'too_large')
    assert.equal(kind(await peer.act('echo', { text: 'y'.repeat(16_300) })), 'too_large', 'an act answer over the limit is refused')
    assert.equal(peer.received.slice(before).some(({ frame }) => frame.method === 'chat.send'), false)

    // A refused message stays in pending until it is tried again, under a new id, or discarded.
    peer.refuseNext('inference_unavailable', { method: 'chat.send' })
    await assert.rejects(aide.chat.send('Think'), { kind: 'inference_unavailable' })
    const [failed] = aide.chat.pending
    assert.equal(failed.error.kind, 'inference_unavailable')
    assert.deepEqual(await aide.chat.retry(failed.id), { thread: 'thread_test', seq: 1 })
    assert.deepEqual(aide.chat.pending, [])
    const sends = peer.received.filter(({ frame }) => frame.method === 'chat.send')
    assert.equal(sends.length, 2)
    assert.notEqual(sends[0].frame.id, sends[1].frame.id)

    // Registering after connection sends hello again, and the subscriptions of the sensors still there go on.
    assert.deepEqual((await peer.subscribe('counter', 100)).result, { interval_ms: 100 })
    assert.equal((await peer.sense('counter')).frame.params.seq, 1)
    let mark = peer.mark()
    aide.actuator({ name: 'boom', description: 'Fails.', run() { throw new Error('It broke.') } })
    const extra = aide.sensor({ name: 'extra', description: 'Comes and goes.', subscribe: { reports: 'state', minIntervalMs: 0, read: () => 1 } })
    const again = await peer.hello({ from: mark })
    assert(again.frame.params.actuators.some(actuator => actuator.name === 'boom'))
    assert(again.frame.params.sensors.some(sensor => sensor.name === 'extra'))
    assert.equal(peer.received.slice(mark).filter(({ frame }) => frame.method === 'hello').length, 1, 'two registrations in one turn make one hello')
    assert.deepEqual((await peer.act('set_counter', { count: 5 })).result, {})
    assert.deepEqual((await peer.sense('counter')).frame.params, { sensor: 'counter', seq: 2, value: { count: 5 } })
    // Anything else an actuator throws is answered as failed, with its message.
    assert.deepEqual((await peer.act('boom')).error, { code: -32000, message: 'It broke.', data: { code: 'failed' } })
    // Removing a sensor sends hello again and ends its subscription.
    assert.deepEqual((await peer.subscribe('extra')).result, { interval_ms: 0 })
    assert.equal((await peer.sense('extra')).frame.params.value, 1)
    mark = peer.mark()
    extra.remove()
    assert.equal((await peer.hello({ from: mark })).frame.params.sensors.some(sensor => sensor.name === 'extra'), false)
    assert.equal(kind(await peer.subscribe('extra')), 'not_found')

    // The relay's forbidden is final: the message is not sent again.
    mark = peer.mark()
    peer.refuseNext('forbidden', { method: 'chat.send' })
    await assert.rejects(aide.chat.send('Not allowed'), { kind: 'forbidden' })
    assert.equal(aide.chat.pending[0].error.kind, 'forbidden')
    aide.chat.discard(aide.chat.pending[0].id)
    assert.equal(peer.received.slice(mark).filter(({ frame }) => frame.method === 'chat.send').length, 1)

    // The relay's paused and gone are shown, and the request that met them fails with their kind.
    for (const refusal of ['paused', 'gone']) {
      peer.refuseNext(refusal)
      await assert.rejects(aide.chat.cancel(), { kind: refusal })
      assert.equal(aide.connection.workspace, refusal)
      assert.equal(aide.connection.ready, false)
    }
  }

  // Optional hello.result.episode: valid with/without otelTraceId, omitted (0.6.0), malformed ignored, and cleared on disconnect/reconnect.
  stage = 'checking hello.result.episode'
  {
    const withOtel = {
      appId: 'light-vs-dark',
      traceId: 'trc_ep_1',
      otelTraceId: '0123456789abcdef0123456789abcdef',
    }
    const { peer, aide } = await scene(sdk, { helloEpisode: { ...withOtel, extra: 'ignored' } })
    const seen = []
    aide.onConnection(connection => seen.push(connection))
    await peer.hello()
    await peer.until(() => aide.connection.ready && aide.connection.episode?.traceId === 'trc_ep_1', { what: 'episode with otelTraceId' })
    assert.deepEqual(aide.connection.episode, withOtel)

    // Repeat hello with the same episode does not emit a duplicate connection update.
    const countBefore = seen.length
    let mark = peer.mark()
    const temp = aide.sensor({ name: 'ep_probe', description: 'Probes episode.', pull: { read: () => 1 } })
    await peer.hello({ from: mark })
    await peer.act('echo', { ok: true })
    assert.equal(seen.length, countBefore)
    assert.deepEqual(aide.connection.episode, withOtel)

    // Valid episode without otelTraceId.
    peer.setHelloEpisode({ appId: 'light-vs-dark', traceId: 'trc_ep_2' })
    mark = peer.mark()
    temp.remove()
    await peer.hello({ from: mark })
    await peer.until(() => aide.connection.episode?.traceId === 'trc_ep_2', { what: 'episode without otelTraceId' })
    assert.deepEqual(aide.connection.episode, { appId: 'light-vs-dark', traceId: 'trc_ep_2' })
    assert.equal('otelTraceId' in aide.connection.episode, false)

    // Valid episode with otelTraceId: null (treated identically to absence) and non-White_Space U+FEFF.
    peer.setHelloEpisode({ appId: 'light\ufeffdark', traceId: 'trc_ep_2_null', otelTraceId: null })
    mark = peer.mark()
    peer.replaceCogent()
    await peer.hello({ from: mark })
    await peer.until(() => aide.connection.episode?.traceId === 'trc_ep_2_null', { what: 'episode with null otelTraceId' })
    assert.deepEqual(aide.connection.episode, { appId: 'light\ufeffdark', traceId: 'trc_ep_2_null' })
    assert.equal('otelTraceId' in aide.connection.episode, false)

    // Cogent replacement clears previous episode before the replacement hello completes.
    const replaceIdx = seen.length
    peer.setHelloEpisode({ appId: 'light-vs-dark', traceId: 'trc_ep_2b' })
    mark = peer.mark()
    peer.replaceCogent()
    await peer.hello({ from: mark })
    await peer.until(() => aide.connection.ready && aide.connection.episode?.traceId === 'trc_ep_2b', { what: 'episode after cogent replacement' })
    assert(
      seen.slice(replaceIdx).some(connection => connection.present && !connection.ready && connection.episode === undefined),
      'cogent replacement cleared stale episode before new hello answered'
    )

    // Retryable hello failure clears episode during retry, then restores it when retry succeeds.
    const retryIdx = seen.length
    peer.refuseNext('unavailable', { method: 'hello' })
    mark = peer.mark()
    const temp2 = aide.sensor({ name: 'ep_retry', description: 'Triggers hello retry.', pull: { read: () => 2 } })
    await peer.waitFor((frame, entry) => frame.method === 'hello' && entry.refused === 'unavailable', { from: mark })
    await peer.until(() => !aide.connection.ready && aide.connection.episode === undefined, { what: 'episode cleared on retryable hello failure' })
    await peer.until(() => aide.connection.ready && aide.connection.episode?.traceId === 'trc_ep_2b', { what: 'episode restored after hello retry', timeoutMs: 10_000 })
    assert(seen.slice(retryIdx).some(connection => !connection.ready && connection.episode === undefined))
    temp2.remove()
    await peer.hello({ from: peer.mark() })

    // Malformed episodes are ignored without breaking hello.
    const malformedCases = [
      'not-an-object',
      ['array'],
      null,
      { appId: '', traceId: 'trc_bad' },
      { appId: '   ', traceId: 'trc_bad' },
      { appId: ' light-vs-dark', traceId: 'trc_bad' },
      { appId: 'light-vs-dark ', traceId: 'trc_bad' },
      { appId: 'light vs dark', traceId: 'trc_bad' },
      { appId: 'light-vs-dark\n', traceId: 'trc_bad' },
      { appId: 'light-vs-dark\u0000', traceId: 'trc_bad' },
      { appId: 'light-vs-dark\u007f', traceId: 'trc_bad' },
      { appId: 'light\u00a0dark', traceId: 'trc_bad' },
      { appId: 'light-vs-dark', traceId: '' },
      { appId: 'light-vs-dark', traceId: ' trc_bad' },
      { appId: 'light-vs-dark', traceId: 'trc_bad ' },
      { appId: 'light-vs-dark', traceId: 'trc bad' },
      { appId: 'light-vs-dark', traceId: 'trc\tbad' },
      { appId: 'light-vs-dark', traceId: 'trc\u001fbad' },
      { appId: 'light-vs-dark', traceId: 'trc_bad', otelTraceId: '00000000000000000000000000000000' },
      { appId: 'light-vs-dark', traceId: 'trc_bad', otelTraceId: '0123456789ABCDEF0123456789ABCDEF' },
      { appId: 'light-vs-dark', traceId: 'trc_bad', otelTraceId: '0123456789abcdef' },
      { appId: 'light-vs-dark', traceId: 'trc_bad', otelTraceId: 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz' },
      { appId: 'light-vs-dark', traceId: 'trc_bad', otelTraceId: 123 },
    ]
    for (const [index, bad] of malformedCases.entries()) {
      peer.setHelloEpisode(bad)
      mark = peer.mark()
      peer.replaceCogent()
      await peer.hello({ from: mark })
      await peer.until(() => aide.connection.ready && aide.connection.episode === undefined, { what: `malformed episode ${index} ignored` })
      assert.equal('episode' in aide.connection, false)
    }
    assert.deepEqual(await aide.chat.send('Still works'), { thread: 'thread_test', seq: 1 })

    // Re-establish episode, then verify presence loss clears it and reconnect without episode stays cleared.
    peer.setHelloEpisode(withOtel)
    mark = peer.mark()
    peer.replaceCogent()
    await peer.hello({ from: mark })
    await peer.until(() => aide.connection.episode?.traceId === 'trc_ep_1', { what: 'episode restored before disconnect' })
    peer.setPresent(false)
    await peer.until(() => !aide.connection.present && aide.connection.episode === undefined, { what: 'episode cleared on presence false' })
    assert.equal('episode' in aide.connection, false)

    peer.setPresent(true)
    await peer.until(() => aide.connection.ready && aide.connection.episode?.traceId === 'trc_ep_1', { what: 'episode restored on presence true' })
    peer.setHelloEpisode(undefined)
    mark = peer.mark()
    const beforeDrop = seen.length
    peer.closeApp()
    await peer.bound({ timeoutMs: 15_000 })
    await peer.hello({ from: mark })
    await peer.until(() => aide.connection.ready && aide.connection.episode === undefined, { what: 'episode cleared after reconnect without episode' })
    assert(seen.slice(beforeDrop).some(connection => connection.socket === 'connecting' && connection.episode === undefined), 'episode cleared while reconnecting')
    assert.equal('episode' in aide.connection, false)
  }

  // The peer itself: a first frame that is not the credential, or none in time, closes the socket with 1008.
  stage = 'checking what the peer does with a bad first frame'
  {
    const { peer } = await scene(sdk, { authTimeoutMs: 200 }, false)
    // An upgrade that asks for a list of subprotocols, even one that holds aide.2, is refused.
    const listed = new WebSocket(peer.url(), ['aide.2', 'aide.1.0.0'])
    assert.match((await new Promise(resolve => listed.on('error', resolve))).message, /400/)
    // Once bound: a binary frame closes the socket with 1003, and a text frame that is not a JSON object is dropped.
    const bound = new WebSocket(peer.url(), 'aide.2')
    bound.on('open', () => bound.send('{"auth":{"token":"any"}}'))
    await new Promise(resolve => bound.once('message', resolve))
    bound.send('[1]')
    bound.send('{"jsonrpc":"2.0","id":"after","method":"chat.history","params":{}}')
    await peer.waitFor(frame => frame.id === 'after')
    assert.deepEqual(peer.received.map(({ frame, dropped }) => [frame.unreadable ?? frame.method, dropped ?? false]), [['[1]', true], ['chat.history', false]])
    bound.send(Buffer.from([1, 2, 3]))
    assert.equal(await new Promise(resolve => bound.on('close', resolve)), 1003)
    for (const first of ['{"jsonrpc":"2.0","id":"1","method":"hello","params":{}}', '{"auth":{"token":""}}', undefined]) {
      const socket = new WebSocket(peer.url(), 'aide.2')
      const closed = new Promise(resolve => socket.on('close', resolve))
      if (first) socket.on('open', () => socket.send(first))
      assert.equal(await closed, 1008)
    }
    assert.equal(peer.connections.filter(connection => connection.bound).length, 1)
  }

  console.log(customSocket ? 'Injected ws:' : 'Native WebSocket:', 'PASS installed SDK: the default script (credential, handshake, hello, chat, sensors, actuators, limits), outbox, long threads, refusals, registration changes')
} catch (error) {
  // Said before anything is put away, so that a cleanup that cannot finish does not hide it.
  console.error(error)
  process.exitCode = 1
} finally {
  stage = 'putting things away'
  lifetime.abort()
  rmSync(scratch, { recursive: true, force: true })
  for (const cleanup of cleanups.reverse()) await cleanup().catch(() => {})
}
clearTimeout(deadline)
