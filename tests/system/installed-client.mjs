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
import { AideLink, type AideWebSocketFactory, type UserMessage } from '@softmax-universe/aide'
const message: UserMessage = { role: 'user', content: 'Hello' }
// @ts-expect-error A user message cannot impersonate a system instruction.
const invalid: UserMessage = { role: 'system', content: 'No' }
const connection: typeof AideLink = AideLink
const createSocket: AideWebSocketFactory = (url, protocol) => new WebSocket(url, protocol)
void message; void invalid; void connection; void createSocket
`)
  execFileSync(new URL('../../node_modules/.bin/tsc', import.meta.url).pathname, [
    '--noEmit', '--strict', '--lib', 'ES2023', '--types', 'node', '--target', 'ES2022',
    '--module', 'ESNext', '--moduleResolution', 'bundler', 'consumer.ts',
  ], { cwd: scratch, stdio: 'pipe' })
  const { AideLink, RelayError } = await import(pathToFileURL(join(scratch, 'node_modules/@softmax-universe/aide/dist/index.js')))
  const requests = []
  let bindings = 0
  let effects = 0
  const receipts = new Map()
  const reverseReply = Promise.withResolvers()
  const notification = Promise.withResolvers()
  const reverseId = crypto.randomUUID()
  server.on('connection', (socket, request) => {
    assert.equal(request.headers['x-aide-test-client'], customSocket ? 'native' : undefined)
    bindings++
    const send = frame => socket.send(JSON.stringify(frame))
    send({ binding: { frontend_id: crypto.randomUUID(), version: '1.0.0', max_message_bytes: 262144 } })
    send({ jsonrpc: '2.0', method: 'aide.presence', params: { present: true } })
    send({ jsonrpc: '2.0', id: reverseId, method: 'browser.snapshot', params: {} })
    socket.on('message', bytes => {
      const frame = JSON.parse(bytes.toString())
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
    onNotification: event => notification.resolve(event),
    onBound: () => {}, onLost: () => {}, onGone: () => assert.fail('Workspace was not retired'), onRetry: () => {},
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
  await assert.rejects(link.call('chat.cancel', { request_id: id }), error => error instanceof RelayError && error.kind === 'paused')
  lifetime.abort()
  await running
  console.log(customSocket ? 'Injected ws:' : 'Native WebSocket:', 'PASS installed SDK: bind, notifications, unsupported reverse request, lost-ack recovery, typed refusal, disconnect')
} finally {
  clearTimeout(deadline)
  lifetime.abort()
  await running
  for (const socket of server.clients) socket.terminate()
  await new Promise(resolve => server.close(resolve))
  rmSync(scratch, { recursive: true, force: true })
}
