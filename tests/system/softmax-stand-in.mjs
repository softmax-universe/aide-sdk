// A stand-in Softmax for sign-in tests in any language: the website's sign-in page, the API's code exchange, and
// the account's workspace, on one loopback port. It fetches nothing and knows no real account.
//
// The sign-in page plays the person too: a GET of `/cli-auth?callback=…` approves at once and redirects to the
// callback with a one-time code, as softmax.com does after the person signs in. So a test "opens the browser" by
// fetching the sign-in address and following the redirect.
//
// Imported, `startSoftmaxStandIn()` returns the stand-in. Run as a program, it prints one JSON line,
// `{"port":…,"server":"http://127.0.0.1:…/api","token":"…"}`, and serves until it is killed.
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'

export const STAND_IN_TOKEN = 'stand-in-credential'
export const STAND_IN_WORKSPACE = '58bda2da-38b3-4d5e-9f3a-0c1d2e3f4a5b'

export async function startSoftmaxStandIn({ port = 0 } = {}) {
  const codes = new Set()
  const standIn = {
    token: STAND_IN_TOKEN,
    /** Every API request received: `{ call, authorization, body }`. */
    seen: [],
    /** The callbacks the sign-in page was asked to send a code to. */
    callbacks: [],
    /** When true, the sign-in page hands out codes that were already used. */
    spent: false,
  }
  const http = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const json = (status, body) =>
      response.writeHead(status, { 'content-type': 'application/json', connection: 'close' }).end(JSON.stringify(body))
    if (request.method === 'GET' && url.pathname === '/cli-auth') {
      // Softmax sends codes only to a loopback address, and by redirect only when asked to.
      const callback = url.searchParams.get('callback') ?? ''
      const to = URL.canParse(callback) ? new URL(callback) : null
      if (to?.protocol !== 'http:' || to.hostname !== '127.0.0.1' || to.searchParams.get('delivery') !== 'redirect')
        return json(400, { detail: 'The callback is not a loopback address that takes a redirect.' })
      standIn.callbacks.push(callback)
      const code = randomUUID()
      if (!standIn.spent) codes.add(code)
      to.searchParams.set('code', code)
      return response.writeHead(302, { location: to.href, connection: 'close' }).end()
    }
    if (!url.pathname.startsWith('/api/observatory/')) return json(404, { detail: 'Not found' })
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null
    const call = `${request.method} ${url.pathname.slice('/api/observatory'.length)}`
    standIn.seen.push({ call, authorization: request.headers.authorization ?? null, body })
    if (call === 'POST /credentials/auth-codes/exchange')
      return codes.delete(body?.code) ? json(200, { token: STAND_IN_TOKEN }) : json(410, { detail: 'Gone' })
    if (request.headers.authorization !== `Bearer ${STAND_IN_TOKEN}`) return json(401, { detail: 'Not authenticated' })
    if (call === 'GET /whoami') return json(200, { subject_type: 'user', user_email: 'player@example.com', scopes: [] })
    if (call === 'GET /v2/hermes')
      return json(200, {
        provisioning_id: STAND_IN_WORKSPACE,
        player_id: 'ply_1',
        status: 'ready',
        backend: 'hosted',
        connected: true,
        can_stop: true,
        can_reset: true,
        detail: '',
      })
    json(501, { detail: `The stand-in has no answer to ${call}` })
  })
  http.listen(port, '127.0.0.1')
  await once(http, 'listening')
  standIn.port = http.address().port
  standIn.site = `http://127.0.0.1:${standIn.port}`
  /** The API server, as `SOFTMAX_API_URL` names it. */
  standIn.server = `${standIn.site}/api`
  standIn.close = () => {
    http.close()
    http.closeAllConnections()
  }
  return standIn
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const standIn = await startSoftmaxStandIn({ port: Number(process.env.STAND_IN_PORT ?? 0) })
  console.log(JSON.stringify({ port: standIn.port, server: standIn.server, token: standIn.token }))
}
