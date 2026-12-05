import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { AideWorkspaceClient } from './index.js'

export interface AideWebsiteAuthOptions {
  /** Public origin of the website receiving the session cookie. */
  origin: string
  /** Stable server-only secret, at least 32 characters. */
  secret: string
  /** Route prefix, defaults to /softmax-cogent. */
  base?: string
  softmaxOrigin?: string
  softmaxApi?: string
}

const SESSION_COOKIE = 'softmax_cogent_session'
const STATE_COOKIE = 'softmax_cogent_state'
const SESSION_SECONDS = 30 * 24 * 60 * 60
const STATE_SECONDS = 10 * 60

const isLocal = (origin: URL) => ['localhost', '127.0.0.1'].includes(origin.hostname)

function cookiesOf(header: string | null | undefined) {
  const cookies = new Map<string, string>()

  for (const part of (header ?? '').split(/;\s*/)) {
    const at = part.indexOf('=')

    if (at > 0) cookies.set(part.slice(0, at), part.slice(at + 1))
  }

  return cookies
}

const sameText = (a: string, b: string) => {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

/** A path on this site only: browsers strip tabs and read `\` as `/`, so `/<tab>/other.example` goes elsewhere. */
function safeReturn(value: string | null) {
  if (!value || value.includes('\\') || [...value].some((character) => character.charCodeAt(0) <= 0x20)) return '/'

  return value.startsWith('/') && !value.startsWith('//') ? value : '/'
}

/** The sign-in window's last page: tells the site's tabs the session is ready, counts down, and closes. */
function signedInPage(channel: string, nonce: string) {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Signed in</title>
<style>body{align-items:center;background:#fffdf4;color:#161616;display:flex;font:16px/1.5 system-ui,sans-serif;justify-content:center;margin:0;min-height:100vh}main{text-align:center}h1{font-size:22px;margin:0 0 4px}p{color:#4a4a4a;margin:0}</style>
<main><h1>You're signed in</h1><p id="left" role="status">Closing in 3</p></main>
<script nonce="${nonce}">
new BroadcastChannel(${JSON.stringify(channel)}).postMessage('signed-in')
const left = document.getElementById('left')
let seconds = 3
const tick = setInterval(() => {
  seconds -= 1
  if (seconds > 0) return void (left.textContent = 'Closing in ' + seconds)
  clearInterval(tick)
  window.close()
  left.textContent = 'You can close this window.'
}, 1000)
</script></html>`
}

/** Mount handle on the website's server. Use sessionCredential only in that server's authenticated API/relay requests. */
export function createAideWebsiteAuth(options: AideWebsiteAuthOptions) {
  const origin = new URL(options.origin)
  const base = (options.base ?? '/softmax-cogent').replace(/\/$/, '')
  const softmax = options.softmaxOrigin ?? 'https://softmax.com'
  const api = new URL(options.softmaxApi ?? `${softmax}/api/observatory`)
  if (api.protocol !== 'https:' && !(api.protocol === 'http:' && isLocal(api)))
    throw new Error('The Softmax API must use HTTPS or a local HTTP origin.')
  if (options.secret.length < 32) throw new Error('The secret must be at least 32 characters.')

  if (origin.protocol !== 'https:' && !isLocal(origin)) throw new Error('The origin must be https.')

  const key = createHash('sha256').update(options.secret).digest()

  /** `purpose` is authenticated, so a session cookie can't be replayed as a sign-in's state, or the reverse. */
  function seal(purpose: string, value: string) {
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, nonce)
    cipher.setAAD(Buffer.from(purpose))
    const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
    return Buffer.concat([nonce, cipher.getAuthTag(), body]).toString('base64url')
  }

  /** Null for anything this server did not seal, including a cookie from before the secret changed. */
  function unseal(purpose: string, value: string | undefined) {
    if (!value) return null

    const raw = Buffer.from(value, 'base64url')

    if (raw.length < 29) return null

    const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12))
    decipher.setAuthTag(raw.subarray(12, 28))
    decipher.setAAD(Buffer.from(purpose))

    try {
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')
    } catch {
      return null
    }
  }

  const cookie = (name: string, value: string, maxAge: number) =>
    `${name}=${value}; HttpOnly; SameSite=Lax; Path=${base}; Max-Age=${maxAge}${origin.protocol === 'https:' ? '; Secure' : ''}`

  /** A cookie sends itself on cross-site requests in some cases, so writes must also say they came from here. */
  function fromThisSite(request: Request) {
    const from = request.headers.get('origin')
    return from ? from === origin.origin : request.headers.get('sec-fetch-site') === 'same-origin'
  }

  function signIn(url: URL) {
    const state = randomBytes(24).toString('base64url')
    const callback = new URL(`${origin.origin}${base}/callback`)
    callback.searchParams.set('state', state)
    // softmax.com brings the browser back itself, so the state can be checked against this browser's cookie.
    callback.searchParams.set('delivery', 'redirect')
    const target = new URL('/cli-auth', softmax)
    target.searchParams.set('callback', callback.href)
    const sealed = seal(
      STATE_COOKIE,
      JSON.stringify({
        state,
        expiresAt: Date.now() + STATE_SECONDS * 1000,
        returnTo: safeReturn(url.searchParams.get('return')),
        // In a window of its own, the page the user was on never leaves.
        popup: url.searchParams.get('popup') === '1',
      })
    )
    return new Response(null, {
      status: 302,
      headers: { location: target.href, 'set-cookie': cookie(STATE_COOKIE, sealed, STATE_SECONDS) },
    })
  }

  async function callback(request: Request, url: URL) {
    const opened = unseal(STATE_COOKIE, cookiesOf(request.headers.get('cookie')).get(STATE_COOKIE))
    const started = opened
      ? (JSON.parse(opened) as { state: string; expiresAt: number; returnTo: string; popup: boolean })
      : null
    const state = url.searchParams.get('state')
    const code = url.searchParams.get('code')

    // This browser must be the one that started this sign-in, or someone could get a victim's approval for themselves.
    if (!started || !(started.expiresAt > Date.now()) || !state || !code || !sameText(started.state, state))
      return new Response('This sign-in did not start in this browser. Please try again.', { status: 400 })

    const exchanged = await fetch(`${api.href.replace(/\/$/, '')}/credentials/auth-codes/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
      redirect: 'manual',
    })

    if (!exchanged.ok) return new Response('Softmax refused the sign-in. Please try again.', { status: 502 })

    const { token } = (await exchanged.json()) as { token?: unknown }
    if (typeof token !== 'string' || !token)
      return new Response('Softmax refused the sign-in. Please try again.', { status: 502 })
    const headers = new Headers()
    headers.append('set-cookie', cookie(SESSION_COOKIE, seal(SESSION_COOKIE, token), SESSION_SECONDS))
    headers.append('set-cookie', cookie(STATE_COOKIE, '', 0))

    if (!started.popup) {
      headers.set('location', `${origin.origin}${safeReturn(started.returnTo)}`)
      return new Response(null, { status: 302, headers })
    }

    const nonce = randomBytes(16).toString('base64')
    headers.set('content-type', 'text/html; charset=utf-8')
    headers.set('cache-control', 'no-store')
    headers.set('referrer-policy', 'no-referrer')
    headers.set('content-security-policy', `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'`)
    return new Response(signedInPage(`softmax-cogent:${base}`, nonce), { status: 200, headers })
  }

  const sessionCredential = (request: Request) =>
    unseal(SESSION_COOKIE, cookiesOf(request.headers.get('cookie')).get(SESSION_COOKIE))

  return {
    /** Returns null if the request is outside this sign-in flow. */
    async handle(request: Request): Promise<Response | null> {
      const url = new URL(request.url)
      if (url.origin !== origin.origin) return null
      if (request.method === 'GET' && url.pathname === base + '/sign-in') return signIn(url)
      if (request.method === 'GET' && url.pathname === base + '/callback') return callback(request, url)
      if (request.method === 'POST' && url.pathname === base + '/sign-out') {
        if (!fromThisSite(request)) return new Response('Cross-site write refused.', { status: 403 })
        return new Response(null, { status: 204, headers: { 'set-cookie': cookie(SESSION_COOKIE, '', 0) } })
      }
      return null
    },
    /** Server-only. The credential must never be returned to the browser. */
    sessionCredential,

    /** Workspace access for this server request. Account credentials stay on the issuing API's origin. */
    workspaceClient(
      request: Request
    ): { kind: 'signed-in'; client: AideWorkspaceClient } | { kind: 'sign-in-required'; signInUrl: string } {
      const credential = sessionCredential(request)
      if (!credential) return { kind: 'sign-in-required', signInUrl: origin.origin + base + '/sign-in' }

      const client = new AideWorkspaceClient({
        baseUrl: api.href,
        fetch: async (input, init) => {
          const outgoing = new Request(input, init)
          if (new URL(outgoing.url).origin !== api.origin) throw new Error('Unexpected Softmax API origin.')
          outgoing.headers.set('authorization', 'Bearer ' + credential)
          return fetch(outgoing, { redirect: 'manual' })
        },
      })
      return { kind: 'signed-in', client }
    },
  }
}
