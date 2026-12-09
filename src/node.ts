// For a desktop program on Node: browser sign-in to Softmax through a loopback callback (the same contract as
// `softmax login` and the Rust crate's `sign_in`), the credential it shares with every other Softmax client on
// the machine, and the account's workspace.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { credentialsFile, forgetCredential, saveCredential, softmaxCredential, softmaxServer } from './credentials.js'
import { AideWorkspaceClient } from './index.js'

export * from './credentials.js'

const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1000

export interface SignInOptions {
  /** Gets the sign-in page to open in the person's browser. Left out, the system's browser is opened. */
  openUrl?: (url: string) => void
  /** The API server to sign in to. `softmaxServer()` unless given. */
  server?: string
  /** What the browser's last page calls the program to return to. "the app" unless given. */
  app?: string
  /** Gives up when aborted. */
  signal?: AbortSignal
  /** How long the person has to finish in the browser. Ten minutes unless given. */
  timeoutMs?: number
  /** The credentials file. `credentialsFile()` unless given. */
  file?: string
}

const escaped = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

const page = (title: string, body: string) =>
  `<!doctype html><meta charset="utf-8"><title>${escaped(title)}</title><style>body{font:15px system-ui,sans-serif;background:#0f1115;color:#d8dce6;display:grid;place-items:center;height:100vh;margin:0}main{max-width:420px;text-align:center}h1{font-size:20px}</style><main><h1>${escaped(title)}</h1><p>${escaped(body)}</p></main>`

// The cross-origin headers let an older sign-in page, which fetches the callback instead of navigating to it,
// see that it worked.
const HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-private-network': 'true',
  connection: 'close',
}

/** The website that hosts the sign-in page of an API server: the server without its `/api`. */
const siteOf = (server: string) => server.replace(/\/api$/, '')

/** Opens `url` in the system's browser. */
export function openInBrowser(url: string) {
  const [command, ...args] =
    process.platform === 'darwin'
      ? ['open', url]
      : process.platform === 'win32'
        ? ['rundll32', 'url.dll,FileProtocolHandler', url]
        : ['xdg-open', url]
  spawn(command, args, { stdio: 'ignore', detached: true })
    .on('error', () => {})
    .unref()
}

async function exchange(server: string, code: string, signal: AbortSignal): Promise<string> {
  const response = await fetch(`${server}/observatory/credentials/auth-codes/exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: code.trim() }),
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  })
  if (response.status === 410) throw new Error('This sign-in code was already used or has expired; sign in again')
  if (!response.ok) throw new Error(`Softmax answered ${response.status} to the sign-in`)
  const body: unknown = await response.json()
  const token = typeof body === 'object' && body !== null ? (body as { token?: unknown }).token : null
  if (typeof token !== 'string' || !token) throw new Error('Softmax returned no credential')
  return token
}

/**
 * Signs in through the browser, saves the credential for every Softmax client on this machine, and returns it.
 * Softmax sends the browser back to a loopback port with a one-time code, which is exchanged for the credential.
 */
export async function signIn(options: SignInOptions = {}): Promise<string> {
  const server = (options.server ?? softmaxServer()).replace(/\/+$/, '')
  // Any page open in the browser can reach the port. The secret keeps one from handing over a code of its own
  // and signing the person in to the wrong account.
  const state = randomBytes(24).toString('base64url')
  const listener = createServer()
  const stop = new AbortController()
  const ended = AbortSignal.any([
    stop.signal,
    AbortSignal.timeout(options.timeoutMs ?? SIGN_IN_TIMEOUT_MS),
    ...(options.signal ? [options.signal] : []),
  ])
  // Softmax only sends codes to loopback by address, so IPv4 alone.
  await new Promise<void>((resolve, reject) => listener.once('error', reject).listen(0, '127.0.0.1', resolve))
  try {
    const token = await new Promise<string>((resolve, reject) => {
      const giveUp = () =>
        reject(ended.reason?.name === 'TimeoutError' ? new Error('The sign-in timed out; try again') : ended.reason)
      if (ended.aborted) giveUp()
      ended.addEventListener('abort', giveUp)
      let answered = false
      listener.on('request', (request, response: ServerResponse) => {
        const url = new URL(request.url ?? '/', 'http://127.0.0.1')
        const code = url.searchParams.get('code')
        // A favicon, another program's guess, or a second callback after the first: none ends the sign-in.
        if (
          answered ||
          request.method !== 'GET' ||
          url.pathname !== '/callback' ||
          url.searchParams.get('state') !== state ||
          !code
        ) {
          // OPTIONS is a browser asking leave to reach a local address first.
          response.writeHead(request.method === 'OPTIONS' ? 204 : 404, HEADERS).end()
          return
        }
        answered = true
        const show = (title: string, body: string) =>
          response.writeHead(200, { ...HEADERS, 'content-type': 'text/html; charset=utf-8' }).end(page(title, body))
        exchange(server, code, ended).then(
          (token) => {
            show('Signed in to Softmax', `You can close this tab and return to ${options.app ?? 'the app'}.`)
            resolve(token)
          },
          (error: Error) => {
            show('Sign-in failed', error.message)
            reject(error)
          }
        )
      })
      // `delivery=redirect` has the page send the browser here, instead of fetching this address from softmax.com
      // in the background, which browsers block for a page reaching into the local network.
      const port = (listener.address() as AddressInfo).port
      const callback = `http://127.0.0.1:${port}/callback?state=${state}&delivery=redirect`
      ;(options.openUrl ?? openInBrowser)(`${siteOf(server)}/cli-auth?callback=${encodeURIComponent(callback)}`)
    })
    saveCredential(token, server, options.file)
    return token
  } finally {
    stop.abort()
    listener.close()
    // After the answer is written; Node ends idle connections at once and the rest as their responses finish.
    listener.closeIdleConnections()
    setTimeout(() => listener.closeAllConnections(), 1000).unref()
  }
}

/** The person's Softmax account on this machine: the shared credential, sign-in, and their workspace. */
export class SoftmaxAccount {
  /** The API server, as `softmax login --server` names it: `https://softmax.com/api`. */
  readonly server: string
  /** The root of the API routes: `<server>/observatory`. */
  readonly api: string
  readonly workspaces: AideWorkspaceClient
  private readonly options: Pick<SignInOptions, 'app' | 'file' | 'timeoutMs'>
  private signingIn: Promise<string> | null = null

  constructor(options: { server?: string } & Pick<SignInOptions, 'app' | 'file' | 'timeoutMs'> = {}) {
    this.server = (options.server ?? softmaxServer()).replace(/\/+$/, '')
    this.api = this.server + '/observatory'
    this.options = { app: options.app, file: options.file ?? credentialsFile(), timeoutMs: options.timeoutMs }
    this.workspaces = new AideWorkspaceClient({ baseUrl: this.api, fetch: (url, init) => this.fetch(url, init) })
  }

  /** The credential: `SOFTMAX_TOKEN`, or the one saved by a sign-in in any client. Null when signed out. */
  token(): string | null {
    return softmaxCredential(this.server, this.options.file)
  }

  /** Signs out: removes the saved credential, for every client on this machine. */
  forget() {
    forgetCredential(this.server, this.options.file)
  }

  /** Signs in through the browser. One sign-in runs at a time: a second call joins the first. */
  signIn(openUrl?: (url: string) => void, signal?: AbortSignal): Promise<string> {
    this.signingIn ??= signIn({ ...this.options, server: this.server, openUrl, signal }).finally(() => {
      this.signingIn = null
    })
    return this.signingIn
  }

  /** A fetch that carries the credential to the Softmax API and nowhere else. */
  fetch: typeof fetch = async (input, init = {}) => {
    const url = input instanceof Request ? input.url : String(input)
    if (!url.startsWith(this.api + '/')) throw new Error(`Refusing to send the Softmax credential to ${url}`)
    const token = this.token()
    if (!token) throw new Error('Not signed in to Softmax')
    const headers = new Headers(init.headers)
    headers.set('authorization', `Bearer ${token}`)
    return fetch(input, { ...init, credentials: undefined, redirect: 'error', headers })
  }

  /** The address of the person's workspace socket, starting or resuming the workspace when it is not running. */
  async relayUrl(signal?: AbortSignal): Promise<{ workspaceId: string; url: string }> {
    const workspace = await this.workspaces.ensureRunning(signal)
    return {
      workspaceId: workspace.provisioning_id,
      url: this.workspaces.relayUrl(workspace.provisioning_id, this.api),
    }
  }
}
