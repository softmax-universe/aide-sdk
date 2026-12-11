// For a desktop program on Node: RFC 8628 Device Authorization Grant sign-in against identity.softmax.com
// (matching `@softmax-universe/identity-client` and the Rust crate's `sign_in`), automatic refresh_token rotation,
// the credential shared with every other Softmax client on the machine, and the account's workspace.
import { spawn } from 'node:child_process'
import {
  credentialsFile,
  forgetCredential,
  isSessionExpired,
  readCredentialsText,
  readOAuthSession,
  savedCredential,
  savedOAuthSession,
  softmaxClientId,
  softmaxCredential,
  softmaxIdentityIssuer,
  softmaxResource,
  softmaxScopes,
  softmaxServer,
  withCredentialsLock,
  writeCredentialUnlocked,
  writeOAuthSessionUnlocked,
  type SavedOAuthSession,
} from './credentials.js'
import { AideWorkspaceClient } from './index.js'

export * from './credentials.js'

export const DEVICE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code'

const HTTP_TIMEOUT_MS = 30_000
const DEFAULT_POLL_INTERVAL_SECONDS = 5
const SLOW_DOWN_INCREMENT_MS = 5_000

export interface DeviceCodeInfo {
  userCode: string
  verificationUri: string
  verificationUriComplete?: string
  expiresIn: number
  interval: number
}

export interface SignInOptions {
  /** Gets the verification page to open in the person's browser. Left out, the system's browser is opened. */
  openUrl?: (url: string) => void
  /** Receives the device code details (`userCode`, `verificationUri`, etc.) before polling begins. */
  onDeviceCode?: (info: DeviceCodeInfo) => void
  /** The API server to file the credential under. `softmaxServer()` unless given. */
  server?: string
  /** The OAuth/OIDC issuer. `softmaxIdentityIssuer()` (`https://identity.softmax.com`) unless given. */
  issuer?: string
  /** The OAuth public client ID. `softmaxClientId()` (`softmax-cli`) unless given. */
  clientId?: string
  /** The OAuth resource (audience). `softmaxResource()` (`https://softmax.com/api`) unless given. */
  resource?: string
  /** Space-separated scopes or list of scopes. `softmaxScopes()` unless given. */
  scopes?: string | readonly string[]
  /** Optional display label kept for compatibility with earlier callers. */
  app?: string
  /** Gives up when aborted. */
  signal?: AbortSignal
  /** Upper bound on how long to wait for browser completion (capped by the server's `expires_in`). */
  timeoutMs?: number
  /** The credentials file. `credentialsFile()` unless given. */
  file?: string
  /** Skip attempting refresh of an expired saved session and start a new Device Code sign-in. */
  force?: boolean
  /** Optional `fetch` implementation for tests. */
  fetch?: typeof fetch
}

export interface RefreshCredentialOptions {
  server?: string
  file?: string
  force?: boolean
  signal?: AbortSignal
  fetch?: typeof fetch
}

class InvalidGrantError extends Error {
  constructor(message = 'Your Softmax sign-in expired; sign in again') {
    super(message)
    this.name = 'InvalidGrantError'
  }
}

const inFlightRefreshes = new Map<string, Promise<string | null>>()

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1'
}

function validateSafeUrl(raw: unknown, label: string): URL {
  if (typeof raw !== 'string' || !raw || /[\s\u0000-\u001f\u007f]/.test(raw)) throw new Error(`Invalid ${label}`)
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(`Invalid ${label}`)
  }
  if (parsed.username || parsed.password) throw new Error(`${label} must not contain credentials`)
  const local = parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)
  if (parsed.protocol !== 'https:' && !local) throw new Error(`${label} must use HTTPS outside localhost`)
  return parsed
}

function normalizeIssuer(raw: string): string {
  const parsed = validateSafeUrl(raw, 'Identity issuer')
  if (parsed.search || parsed.hash) throw new Error('Identity issuer must not contain a query or fragment')
  return raw.replace(/\/+$/, '')
}

function validateUserCode(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim() || /[\u0000-\u001f\u007f]/.test(raw))
    throw new Error('Identity returned an invalid user_code')
  return raw.trim()
}

function normalizeScopes(scopes: string | readonly string[] | undefined): string {
  const raw = scopes === undefined ? softmaxScopes() : typeof scopes === 'string' ? scopes : scopes.join(' ')
  const trimmed = raw.trim()
  if (!trimmed) throw new Error('OAuth scopes must not be empty')
  return trimmed
}

function combineSignals(signals: readonly (AbortSignal | undefined)[]): AbortSignal {
  const active = signals.filter((signal): signal is AbortSignal => signal !== undefined)
  return active.length === 1 ? active[0]! : AbortSignal.any(active)
}

function waitForDelay(delayMs: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, delayMs)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

const KNOWN_OAUTH_ERRORS = new Set([
  'authorization_pending',
  'slow_down',
  'access_denied',
  'expired_token',
  'invalid_grant',
  'invalid_client',
  'invalid_scope',
  'unauthorized_client',
  'invalid_request',
  'unsupported_grant_type',
  'server_error',
  'temporarily_unavailable',
])

async function parseOAuthErrorCode(response: Response): Promise<string | null> {
  const body: unknown = await response.json().catch(() => null)
  if (typeof body !== 'object' || body === null) return null
  const code = (body as { error?: unknown }).error
  return typeof code === 'string' && KNOWN_OAUTH_ERRORS.has(code) ? code : null
}

function formatOAuthError(code: string | null, status: number): string {
  switch (code) {
    case 'access_denied':
      return 'Sign-in was denied'
    case 'expired_token':
      return 'The sign-in code expired; try again'
    case 'invalid_grant':
      return 'Your Softmax sign-in expired; sign in again'
    case 'invalid_client':
      return 'Softmax rejected the sign-in client'
    case 'invalid_scope':
      return 'Softmax rejected the requested sign-in scopes'
    case 'unauthorized_client':
      return 'This client is not authorized for device sign-in'
    case 'invalid_request':
      return 'Softmax rejected the sign-in request'
    case 'unsupported_grant_type':
      return 'Identity does not support this sign-in grant type'
    case 'server_error':
    case 'temporarily_unavailable':
      return `Identity is temporarily unavailable (HTTP ${status})`
    default:
      // Never echo untrusted server error strings that could contain secrets.
      return `Softmax sign-in failed (HTTP ${status})`
  }
}

async function parseTokenResponse(
  response: Response,
  context: {
    issuer: string
    clientId: string
    resource?: string
    fallbackScope?: string
    fallbackRefreshToken?: string
  }
): Promise<SavedOAuthSession> {
  const body: unknown = await response.json().catch(() => null)
  if (typeof body !== 'object' || body === null) throw new Error('Identity returned an unreadable token response')
  const record = body as Record<string, unknown>

  const accessToken = record.access_token
  if (typeof accessToken !== 'string' || !accessToken) throw new Error('Identity returned no access token')

  const tokenType = record.token_type
  if (tokenType !== undefined && (typeof tokenType !== 'string' || tokenType.toLowerCase() !== 'bearer'))
    throw new Error('Identity returned an unsupported token type')

  const refreshToken =
    typeof record.refresh_token === 'string' && record.refresh_token
      ? record.refresh_token
      : context.fallbackRefreshToken

  const expiresIn = record.expires_in
  let expiresAt: number | undefined
  if (typeof expiresIn === 'number' && Number.isFinite(expiresIn) && expiresIn > 0) {
    expiresAt = Math.floor(Date.now() / 1000) + Math.floor(expiresIn)
  }

  const scope = typeof record.scope === 'string' && record.scope.trim() ? record.scope.trim() : context.fallbackScope

  const session: SavedOAuthSession = {
    accessToken,
    issuer: context.issuer,
    clientId: context.clientId,
  }
  if (refreshToken) session.refreshToken = refreshToken
  if (expiresAt !== undefined) session.expiresAt = expiresAt
  if (context.resource) session.resource = context.resource
  if (scope) session.scope = scope
  return session
}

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

async function refreshLocked(
  server: string,
  file: string,
  options: { force?: boolean; signal?: AbortSignal; fetch: typeof fetch }
): Promise<string | null> {
  return withCredentialsLock(
    file,
    async () => {
      const currentText = readCredentialsText(file)
      const session = savedOAuthSession(currentText, server)
      if (!session) return savedCredential(currentText, server)
      if (!options.force && !isSessionExpired(session)) return session.accessToken
      if (!session.refreshToken) return null

      const issuer = normalizeIssuer(session.issuer)
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: session.clientId,
        refresh_token: session.refreshToken,
      })
      if (session.resource) body.set('resource', session.resource)

      const response = await options.fetch(`${issuer}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body,
        redirect: 'error',
        signal: combineSignals([AbortSignal.timeout(HTTP_TIMEOUT_MS), options.signal]),
      })

      if (!response.ok) {
        const errorCode = await parseOAuthErrorCode(response)
        if (errorCode === 'invalid_grant') {
          const latest = savedOAuthSession(readCredentialsText(file), server)
          if (latest && latest.refreshToken === session.refreshToken) {
            writeCredentialUnlocked(file, server, null)
          }
          throw new InvalidGrantError()
        }
        throw new Error(formatOAuthError(errorCode, response.status))
      }

      const rotated = await parseTokenResponse(response, {
        issuer,
        clientId: session.clientId,
        resource: session.resource,
        fallbackScope: session.scope,
        fallbackRefreshToken: session.refreshToken,
      })

      // Re-verify the on-disk session was not signed out or replaced while `/token` was in flight.
      const latestText = readCredentialsText(file)
      const latestSession = savedOAuthSession(latestText, server)
      if (!latestSession || latestSession.refreshToken !== session.refreshToken) {
        return savedCredential(latestText, server)
      }

      writeOAuthSessionUnlocked(file, server, rotated, { dropPlayerSessions: false })
      return rotated.accessToken
    },
    options.signal
  )
}

/**
 * Returns a valid credential for `server`, automatically refreshing an expired OAuth session using its
 * `refresh_token` (with rotation and cross-process locking). Legacy static credentials without OAuth metadata are
 * returned as-is. Returns `null` when signed out or when the refresh token has expired (`invalid_grant`).
 */
export async function getValidCredential(options: RefreshCredentialOptions = {}): Promise<string | null> {
  if (process.env.SOFTMAX_TOKEN) return process.env.SOFTMAX_TOKEN

  const server = (options.server ?? softmaxServer()).replace(/\/+$/, '')
  const file = options.file ?? credentialsFile()
  const fetchImpl = options.fetch ?? fetch

  const text = readCredentialsText(file)
  const session = savedOAuthSession(text, server)
  if (!session) return savedCredential(text, server)
  if (!options.force && !isSessionExpired(session)) return session.accessToken
  if (!session.refreshToken) return null

  const key = `${file}\0${server}`
  let pending = inFlightRefreshes.get(key)
  if (!pending) {
    pending = refreshLocked(server, file, {
      force: options.force,
      signal: options.signal,
      fetch: fetchImpl,
    })
      .catch((error) => {
        if (error instanceof InvalidGrantError) return null
        throw error
      })
      .finally(() => {
        if (inFlightRefreshes.get(key) === pending) inFlightRefreshes.delete(key)
      })
    inFlightRefreshes.set(key, pending)
  }
  return pending
}

/**
 * Signs in via RFC 8628 Device Authorization Grant against `identity.softmax.com` (or `options.issuer`), persists
 * the access token, refresh token, expiry, issuer, and client ID at 0600 permissions, and returns the access token.
 *
 * When an expired OAuth session with a matching issuer and client ID already has a `refresh_token` on disk (and
 * `options.force` is not set), it refreshes silently before prompting the user.
 */
export async function signIn(options: SignInOptions = {}): Promise<string> {
  const server = (options.server ?? softmaxServer()).replace(/\/+$/, '')
  const issuer = normalizeIssuer(options.issuer ?? softmaxIdentityIssuer())
  const clientId = (options.clientId ?? softmaxClientId()).trim()
  if (!clientId) throw new Error('OAuth clientId must not be empty')
  const resource = (options.resource ?? softmaxResource()).replace(/\/+$/, '')
  const scope = normalizeScopes(options.scopes)
  const file = options.file ?? credentialsFile()
  const fetchImpl = options.fetch ?? fetch

  if (!options.force) {
    const existing = readOAuthSession(server, file)
    if (
      existing &&
      isSessionExpired(existing) &&
      existing.refreshToken &&
      existing.clientId === clientId &&
      existing.issuer.replace(/\/+$/, '') === issuer
    ) {
      const refreshed = await getValidCredential({ server, file, signal: options.signal, fetch: fetchImpl })
      if (refreshed) return refreshed
    }
  }

  const startBody = new URLSearchParams({
    client_id: clientId,
    scope,
  })
  if (resource) startBody.set('resource', resource)

  const startResponse = await fetchImpl(`${issuer}/device/authorize`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: startBody,
    redirect: 'error',
    signal: combineSignals([AbortSignal.timeout(HTTP_TIMEOUT_MS), options.signal]),
  })
  if (!startResponse.ok) {
    const errorCode = await parseOAuthErrorCode(startResponse)
    throw new Error(formatOAuthError(errorCode, startResponse.status))
  }

  const rawAuth: unknown = await startResponse.json().catch(() => null)
  if (typeof rawAuth !== 'object' || rawAuth === null)
    throw new Error('Identity returned an unreadable device authorization response')
  const auth = rawAuth as Record<string, unknown>

  const deviceCode = auth.device_code
  if (typeof deviceCode !== 'string' || !deviceCode) throw new Error('Identity returned no device_code')
  const userCode = validateUserCode(auth.user_code)
  const verificationUri = validateSafeUrl(auth.verification_uri, 'verification_uri').href
  const verificationUriComplete =
    auth.verification_uri_complete !== undefined && auth.verification_uri_complete !== null
      ? validateSafeUrl(auth.verification_uri_complete, 'verification_uri_complete').href
      : undefined

  const expiresIn = auth.expires_in
  if (typeof expiresIn !== 'number' || !Number.isFinite(expiresIn) || expiresIn <= 0)
    throw new Error('Identity returned an invalid expires_in')

  const rawInterval = auth.interval
  const interval =
    rawInterval === undefined || rawInterval === null
      ? DEFAULT_POLL_INTERVAL_SECONDS
      : typeof rawInterval === 'number' && Number.isFinite(rawInterval) && rawInterval > 0
        ? rawInterval
        : DEFAULT_POLL_INTERVAL_SECONDS

  const info: DeviceCodeInfo = {
    userCode,
    verificationUri,
    ...(verificationUriComplete ? { verificationUriComplete } : {}),
    expiresIn,
    interval,
  }

  const budgetMs =
    options.timeoutMs !== undefined
      ? Math.min(options.timeoutMs, Math.floor(expiresIn * 1000))
      : Math.floor(expiresIn * 1000)
  const deadline = Date.now() + budgetMs
  const timeoutSignal = AbortSignal.timeout(Math.max(1, budgetMs))
  const pollSignal = combineSignals([timeoutSignal, options.signal])

  if (options.onDeviceCode) {
    options.onDeviceCode(info)
  } else if (!options.openUrl) {
    // RFC 8628 §3.3.1: always communicate the user code alongside the verification URI.
    process.stderr.write(`Sign in at ${info.verificationUri} and enter code: ${info.userCode}\n`)
  }
  const targetUrl = verificationUriComplete ?? verificationUri
  ;(options.openUrl ?? openInBrowser)(targetUrl)

  let intervalMs = Math.max(1, Math.round(interval * 1000))

  while (true) {
    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0) throw new Error('The sign-in timed out; try again')
    try {
      await waitForDelay(Math.min(intervalMs, remainingMs), pollSignal)
    } catch (error) {
      if (timeoutSignal.aborted && !options.signal?.aborted) throw new Error('The sign-in timed out; try again')
      throw error
    }
    if (Date.now() >= deadline) throw new Error('The sign-in timed out; try again')

    const pollBody = new URLSearchParams({
      grant_type: DEVICE_GRANT_TYPE,
      client_id: clientId,
      device_code: deviceCode,
    })

    let pollResponse: Response
    try {
      pollResponse = await fetchImpl(`${issuer}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: pollBody,
        redirect: 'error',
        signal: combineSignals([pollSignal, AbortSignal.timeout(HTTP_TIMEOUT_MS)]),
      })
    } catch (error) {
      if (timeoutSignal.aborted && !options.signal?.aborted) throw new Error('The sign-in timed out; try again')
      throw error
    }

    if (!pollResponse.ok) {
      const errorCode = await parseOAuthErrorCode(pollResponse)
      if (errorCode === 'authorization_pending') continue
      if (errorCode === 'slow_down') {
        intervalMs += SLOW_DOWN_INCREMENT_MS
        continue
      }
      throw new Error(formatOAuthError(errorCode, pollResponse.status))
    }

    const session = await parseTokenResponse(pollResponse, {
      issuer,
      clientId,
      resource: resource || undefined,
      fallbackScope: scope,
    })
    if (options.signal?.aborted) throw options.signal.reason
    if (timeoutSignal.aborted || Date.now() >= deadline) throw new Error('The sign-in timed out; try again')

    await withCredentialsLock(
      file,
      async () => {
        writeOAuthSessionUnlocked(file, server, session, { dropPlayerSessions: true })
      },
      options.signal
    )
    return session.accessToken
  }
}

/** The person's Softmax account on this machine: the shared credential, sign-in, and their workspace. */
export class SoftmaxAccount {
  /** The API server, as `softmax login --server` names it: `https://softmax.com/api`. */
  readonly server: string
  /** The root of the API routes: `<server>/observatory`. */
  readonly api: string
  readonly workspaces: AideWorkspaceClient
  private readonly options: Pick<
    SignInOptions,
    'app' | 'file' | 'timeoutMs' | 'issuer' | 'clientId' | 'resource' | 'scopes' | 'onDeviceCode' | 'fetch'
  >
  private signingIn: Promise<string> | null = null

  constructor(
    options: { server?: string } & Pick<
      SignInOptions,
      'app' | 'file' | 'timeoutMs' | 'issuer' | 'clientId' | 'resource' | 'scopes' | 'onDeviceCode' | 'fetch'
    > = {}
  ) {
    this.server = (options.server ?? softmaxServer()).replace(/\/+$/, '')
    this.api = this.server + '/observatory'
    this.options = {
      app: options.app,
      file: options.file ?? credentialsFile(),
      timeoutMs: options.timeoutMs,
      issuer: options.issuer,
      clientId: options.clientId,
      resource: options.resource,
      scopes: options.scopes,
      onDeviceCode: options.onDeviceCode,
      fetch: options.fetch,
    }
    this.workspaces = new AideWorkspaceClient({ baseUrl: this.api, fetch: (url, init) => this.fetch(url, init) })
  }

  /** The credential: `SOFTMAX_TOKEN`, or the one saved by a sign-in in any client. Null when signed out. */
  token(): string | null {
    return softmaxCredential(this.server, this.options.file)
  }

  /**
   * A valid credential for this server, automatically refreshing an expired OAuth session using its `refresh_token`.
   * Returns null when signed out or when the refresh token is no longer valid.
   */
  validToken(signal?: AbortSignal): Promise<string | null> {
    return getValidCredential({
      server: this.server,
      file: this.options.file,
      signal,
      fetch: this.options.fetch,
    })
  }

  /** Signs out: removes the saved credential and OAuth session, for every client on this machine. */
  forget() {
    forgetCredential(this.server, this.options.file)
  }

  /** Signs in via Device Code (or silent refresh if expired). One sign-in runs at a time: a second call joins it. */
  signIn(openUrl?: (url: string) => void, signal?: AbortSignal): Promise<string> {
    this.signingIn ??= signIn({ ...this.options, server: this.server, openUrl, signal }).finally(() => {
      this.signingIn = null
    })
    return this.signingIn
  }

  /** A fetch that carries a valid credential (refreshing if expired) to the Softmax API and nowhere else. */
  fetch: typeof fetch = async (input, init = {}) => {
    const url = input instanceof Request ? input.url : String(input)
    if (!url.startsWith(this.api + '/')) throw new Error(`Refusing to send the Softmax credential to ${url}`)
    const token = await this.validToken(init.signal ?? undefined)
    if (!token) throw new Error('Not signed in to Softmax')
    const headers = new Headers(init.headers)
    headers.set('authorization', `Bearer ${token}`)
    const fetchImpl = this.options.fetch ?? fetch
    return fetchImpl(input, { ...init, credentials: undefined, redirect: 'error', headers })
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
