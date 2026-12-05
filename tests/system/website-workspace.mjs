// Exercise the published server and workspace interfaces across sign-in, provisioning and resume.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { AideWorkspaceClient } from '@softmax-universe/aide'
import { createAideWebsiteAuth } from '@softmax-universe/aide/server'

const requests = []
const record = {
  provisioning_id: '71c1d827-8cf6-42f6-a203-b445094382bd',
  player_id: 'default',
  backend: 'kubernetes',
  status: 'ready',
  detail: '',
  connected: true,
  can_stop: true,
  can_reset: true,
}
let workspace = null
let redirectWorkspace = false
const platform = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const data = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null
  requests.push([req.method, req.url, data])
  res.setHeader('content-type', 'application/json')
  if (req.url === '/credentials/auth-codes/exchange' && data?.code === 'redirect-code') {
    res.writeHead(307, { location: '/redirect-target' }).end()
    return
  }
  if (req.url === '/credentials/auth-codes/exchange' && data?.code === 'test-code') {
    res.end(JSON.stringify({ token: 'test-user-token' }))
    return
  }
  if (req.headers.authorization !== 'Bearer test-user-token') {
    res.writeHead(401).end(JSON.stringify({ detail: 'Sign in.' }))
    return
  }
  if (req.url === '/v2/hermes' && redirectWorkspace) res.writeHead(307, { location: '/redirect-target' }).end('{}')
  else if (req.url === '/v2/hermes') res.end(JSON.stringify(workspace))
  else if (req.url === '/players')
    res.end(
      JSON.stringify([
        { id: 'disabled', disabled_at: '2026-01-01' },
        { id: 'other' },
        { id: 'default', is_default: true },
      ])
    )
  else if (req.url === '/v2/cogents' && req.method === 'POST' && data.player_id === 'default') res.end('{}')
  else if (
    req.method === 'PUT' &&
    (req.url === '/v2/cogents/default/hermes' ||
      (req.url === '/v2/cogents/default/hermes/lifecycle' && data.desired_state === 'running'))
  ) {
    workspace = { ...record }
    res.end(JSON.stringify(workspace))
  } else res.writeHead(404).end('{}')
})
platform.listen(0, '127.0.0.1')
await once(platform, 'listening')
try {
  const api = 'http://127.0.0.1:' + platform.address().port
  const website = 'https://website.example'
  const auth = createAideWebsiteAuth({ origin: website, secret: 'a'.repeat(32), softmaxApi: api })
  const start = await auth.handle(new Request(website + '/softmax-cogent/sign-in?return=/play'))
  assert.equal(start.status, 302)
  const approval = new URL(start.headers.get('location'))
  assert.equal(approval.origin + approval.pathname, 'https://softmax.com/cli-auth')
  const callback = new URL(approval.searchParams.get('callback'))
  assert.equal(callback.searchParams.get('delivery'), 'redirect')
  callback.searchParams.set('code', 'test-code')
  assert.equal((await auth.handle(new Request(callback))).status, 400)
  assert.deepEqual(requests, [])
  const stateCookie = start.headers.getSetCookie()[0].split(';')[0]
  const originalNow = Date.now
  try {
    Date.now = () => originalNow() + 11 * 60 * 1000
    assert.equal((await auth.handle(new Request(callback, { headers: { cookie: stateCookie } }))).status, 400)
  } finally {
    Date.now = originalNow
  }
  assert.deepEqual(requests, [])
  const signedIn = await auth.handle(new Request(callback, { headers: { cookie: stateCookie } }))
  assert.equal(signedIn.headers.get('location'), website + '/play')
  const [session, clearState] = signedIn.headers.getSetCookie()
  assert.match(session, /HttpOnly;/)
  assert.match(session, /; Secure/)
  assert.match(clearState, /Max-Age=0/)
  assert.ok(!session.includes('test-user-token'))
  const unauthenticated = auth.workspaceClient(new Request(website))
  assert.deepEqual(unauthenticated, { kind: 'sign-in-required', signInUrl: website + '/softmax-cogent/sign-in' })
  const signedInRequest = new Request(website, { headers: { cookie: session.split(';')[0] } })
  const access = auth.workspaceClient(signedInRequest)
  assert.equal(access.kind, 'signed-in')
  const { client } = access
  assert(client instanceof AideWorkspaceClient)
  assert.equal(await client.current(), null)
  assert.deepEqual(
    requests.map(([method, path]) => [method, path]),
    [
      ['POST', '/credentials/auth-codes/exchange'],
      ['GET', '/v2/hermes'],
    ]
  )
  assert.deepEqual(await client.ensureRunning(), record)
  workspace.status = 'stopped'
  assert.deepEqual(await client.ensureRunning(), record)
  assert.deepEqual(requests.at(-1), ['PUT', '/v2/cogents/default/hermes/lifecycle', { desired_state: 'running' }])
  assert.deepEqual(await client.ensureRunning(), record)
  assert.deepEqual(requests.at(-1), ['GET', '/v2/hermes', null])
  assert.equal(
    client.relayUrl(record.provisioning_id, website),
    api.replace('http:', 'ws:') + '/v2/workspaces/' + record.provisioning_id + '/aide/2/frontend'
  )
  callback.searchParams.set('code', 'redirect-code')
  const refused = await auth.handle(new Request(callback, { headers: { cookie: stateCookie } }))
  assert.equal(refused.status, 502)
  assert.equal(refused.headers.get('set-cookie'), null)
  redirectWorkspace = true
  await assert.rejects(client.current(), (error) => error.kind === 'workspace_request_failed' && error.data.status === 307)
  assert(!requests.some(([, path]) => path === '/redirect-target'))
  const malformed = await auth.handle(new Request(website + '/softmax-cogent/sign-in?return=%2F%2F%5B'))
  assert.equal(malformed.status, 302)
  const signOut = await auth.handle(
    new Request(website + '/softmax-cogent/sign-out', { method: 'POST', headers: { origin: website } })
  )
  assert.equal(signOut.status, 204)
  assert.match(signOut.headers.get('set-cookie'), /Max-Age=0/)
} finally {
  await new Promise((resolve) => platform.close(resolve))
}
