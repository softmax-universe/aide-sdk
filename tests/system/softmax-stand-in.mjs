// A stand-in Softmax + Identity server for sign-in tests in any language: RFC 8628 Device Authorization Grant
// (`/device/authorize`, `/device`, `/token`), OAuth 2.0 single-use `refresh_token` rotation, and the account's
// workspace API, all on one loopback port. It fetches nothing and knows no real account.
//
// The `/device?user_code=...` page plays the person too: a GET approves (or denies/expires when configured) the
// matching user code immediately, so a test "opens the browser" by fetching the verification URL.
//
// Imported, `startSoftmaxStandIn()` returns the stand-in. Run as a program, it prints one JSON line,
// `{"port":...,"server":"http://127.0.0.1:.../api","issuer":"http://127.0.0.1:...","token":"...","refreshToken":"..."}`,
// and serves until it is killed.
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'

export const STAND_IN_TOKEN = 'stand-in-credential'
export const STAND_IN_REFRESH_TOKEN = 'stand-in-refresh-seed'
export const STAND_IN_WORKSPACE = '58bda2da-38b3-4d5e-9f3a-0c1d2e3f4a5b'

export async function startSoftmaxStandIn({ port = 0, interval = 1 } = {}) {
  let codeCounter = 0
  let tokenCounter = 0
  const devicesByCode = new Map()
  const devicesByUserCode = new Map()
  const validAccessTokens = new Set([STAND_IN_TOKEN])
  const refreshTokens = new Map([
    [
      STAND_IN_REFRESH_TOKEN,
      {
        clientId: 'softmax-cli',
        resource: 'https://softmax.com/api',
        scope: 'openid profile email offline_access softmax:account cogents:converse',
      },
    ],
  ])

  const standIn = {
    token: STAND_IN_TOKEN,
    refreshToken: STAND_IN_REFRESH_TOKEN,
    interval,
    /** Every API request received under `/api/observatory/*`: `{ call, authorization, body }`. */
    seen: [],
    /** Every `/device/authorize` request form payload received. */
    deviceRequests: [],
    /** Every `/token` request form payload received. */
    tokenRequests: [],
    /** Outcome applied when `/device?user_code=...` is fetched: `'approve'`, `'deny'`, or `'expire'`. */
    outcome: 'approve',
    /** Number of `authorization_pending` responses to emit even after approval. */
    pendingBeforeApprove: 0,
    /** Number of `slow_down` responses to emit on device polling. */
    slowDownCount: 0,
    /** When true, omit `verification_uri_complete` in `/device/authorize`. */
    omitCompleteUri: false,
    /** Optional refresh failure override: OAuth error string or HTTP status number (e.g. 500). */
    failRefreshWith: null,
    /** Optional artificial delay (ms) on `refresh_token` token responses (useful for concurrency tests). */
    refreshDelayMs: 0,
    /** Expires a pending device code immediately by user_code or all active device codes. */
    expireAllDevices() {
      for (const device of devicesByCode.values()) device.status = 'expired'
    },
    /** Approves a pending device code by user_code. */
    approveUserCode(userCode) {
      const device = devicesByUserCode.get(userCode)
      if (device) device.status = 'approved'
    },
  }

  const http = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const json = (status, body) =>
      response.writeHead(status, { 'content-type': 'application/json', connection: 'close' }).end(JSON.stringify(body))

    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const rawBody = Buffer.concat(chunks).toString('utf8')

    if (request.method === 'POST' && url.pathname === '/device/authorize') {
      const form = new URLSearchParams(rawBody)
      const clientId = form.get('client_id') ?? ''
      const scope = form.get('scope') ?? ''
      const resource = form.get('resource') ?? ''
      standIn.deviceRequests.push({ client_id: clientId, scope, resource })
      if (!clientId) return json(400, { error: 'invalid_client' })
      if (!scope) return json(400, { error: 'invalid_scope' })

      codeCounter += 1
      const deviceCode = `dev_${randomUUID()}`
      const userCode = `SOFT-${String(codeCounter).padStart(4, '0')}`
      const device = {
        deviceCode,
        userCode,
        clientId,
        scope,
        resource,
        status: 'pending',
        pendingRemaining: standIn.pendingBeforeApprove,
        slowDownRemaining: standIn.slowDownCount,
      }
      devicesByCode.set(deviceCode, device)
      devicesByUserCode.set(userCode, device)

      const verificationUri = `${standIn.issuer}/device`
      const payload = {
        device_code: deviceCode,
        user_code: userCode,
        verification_uri: verificationUri,
        expires_in: 600,
        interval: standIn.interval,
      }
      if (!standIn.omitCompleteUri) {
        payload.verification_uri_complete = `${verificationUri}?user_code=${encodeURIComponent(userCode)}`
      }
      return json(200, payload)
    }

    if (request.method === 'GET' && url.pathname === '/device') {
      const userCode = url.searchParams.get('user_code') ?? ''
      const device = devicesByUserCode.get(userCode)
      if (!device) {
        return response
          .writeHead(404, { 'content-type': 'text/html; charset=utf-8', connection: 'close' })
          .end('<h1>Unknown code</h1>')
      }
      if (standIn.outcome === 'deny') {
        device.status = 'denied'
        return response
          .writeHead(200, { 'content-type': 'text/html; charset=utf-8', connection: 'close' })
          .end('<h1>Sign-in denied</h1>')
      }
      if (standIn.outcome === 'expire') {
        device.status = 'expired'
        return response
          .writeHead(200, { 'content-type': 'text/html; charset=utf-8', connection: 'close' })
          .end('<h1>Sign-in expired</h1>')
      }
      device.status = 'approved'
      return response
        .writeHead(200, { 'content-type': 'text/html; charset=utf-8', connection: 'close' })
        .end('<h1>Signed in to Softmax</h1>')
    }

    if (request.method === 'POST' && url.pathname === '/token') {
      const form = new URLSearchParams(rawBody)
      const grantType = form.get('grant_type') ?? ''
      const clientId = form.get('client_id') ?? ''
      const deviceCode = form.get('device_code') ?? ''
      const refreshToken = form.get('refresh_token') ?? ''
      const resource = form.get('resource') ?? ''
      standIn.tokenRequests.push({
        grant_type: grantType,
        client_id: clientId,
        device_code: deviceCode,
        refresh_token: refreshToken,
        resource,
      })

      if (grantType === 'urn:ietf:params:oauth:grant-type:device_code') {
        const device = devicesByCode.get(deviceCode)
        if (!device || device.clientId !== clientId) return json(400, { error: 'invalid_grant' })
        if (device.slowDownRemaining > 0) {
          device.slowDownRemaining -= 1
          return json(400, { error: 'slow_down' })
        }
        if (device.status === 'denied') {
          devicesByCode.delete(deviceCode)
          devicesByUserCode.delete(device.userCode)
          return json(400, { error: 'access_denied' })
        }
        if (device.status === 'expired') {
          devicesByCode.delete(deviceCode)
          devicesByUserCode.delete(device.userCode)
          return json(400, { error: 'expired_token' })
        }
        if (device.status === 'pending') return json(400, { error: 'authorization_pending' })
        if (device.pendingRemaining > 0) {
          device.pendingRemaining -= 1
          return json(400, { error: 'authorization_pending' })
        }

        devicesByCode.delete(deviceCode)
        devicesByUserCode.delete(device.userCode)
        tokenCounter += 1
        const accessToken = tokenCounter === 1 ? STAND_IN_TOKEN : `stand-in-credential-${tokenCounter}`
        const nextRefresh = `stand-in-refresh-${tokenCounter}`
        validAccessTokens.add(accessToken)
        refreshTokens.set(nextRefresh, {
          clientId: device.clientId,
          resource: device.resource,
          scope: device.scope,
        })
        standIn.token = accessToken
        standIn.refreshToken = nextRefresh
        return json(200, {
          access_token: accessToken,
          refresh_token: nextRefresh,
          token_type: 'Bearer',
          expires_in: 3600,
          scope: device.scope,
        })
      }

      if (grantType === 'refresh_token') {
        if (standIn.refreshDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, standIn.refreshDelayMs))
        }
        if (typeof standIn.failRefreshWith === 'number') {
          return json(standIn.failRefreshWith, { error: 'server_error' })
        }
        if (typeof standIn.failRefreshWith === 'string') {
          return json(400, { error: standIn.failRefreshWith })
        }
        const entry = refreshTokens.get(refreshToken)
        if (!entry || entry.clientId !== clientId) return json(400, { error: 'invalid_grant' })
        // Strict single-use rotation: consume the old refresh token.
        refreshTokens.delete(refreshToken)
        tokenCounter += 1
        const accessToken = `stand-in-refreshed-${tokenCounter}`
        const nextRefresh = `stand-in-refresh-rot-${tokenCounter}`
        validAccessTokens.add(accessToken)
        refreshTokens.set(nextRefresh, {
          clientId: entry.clientId,
          resource: resource || entry.resource,
          scope: entry.scope,
        })
        standIn.token = accessToken
        standIn.refreshToken = nextRefresh
        return json(200, {
          access_token: accessToken,
          refresh_token: nextRefresh,
          token_type: 'Bearer',
          expires_in: 3600,
          scope: entry.scope,
        })
      }

      return json(400, { error: 'unsupported_grant_type' })
    }

    if (!url.pathname.startsWith('/api/observatory/')) return json(404, { detail: 'Not found' })
    const body = rawBody.length ? JSON.parse(rawBody) : null
    const call = `${request.method} ${url.pathname.slice('/api/observatory'.length)}`
    standIn.seen.push({ call, authorization: request.headers.authorization ?? null, body })
    const authHeader = request.headers.authorization ?? ''
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : ''
    if (!validAccessTokens.has(bearer)) return json(401, { detail: 'Not authenticated' })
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
  standIn.issuer = standIn.site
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
  console.log(
    JSON.stringify({
      port: standIn.port,
      server: standIn.server,
      issuer: standIn.issuer,
      token: standIn.token,
      refreshToken: standIn.refreshToken,
    })
  )
}
