import { AideError, connectAide, type Aide, type AideOptions } from './aide'

/** The account's workspace, as the Softmax API describes it. */
export interface AideWorkspace {
  provisioning_id: string
  player_id: string
  status: 'provisioning' | 'ready' | 'failed' | 'resetting' | 'stopping' | 'stopped' | 'suspended'
  backend: string
  connected: boolean
  can_stop: boolean
  can_reset: boolean
  detail: string
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function workspaceOf(value: unknown): AideWorkspace {
  if (
    !isObject(value) ||
    typeof value.provisioning_id !== 'string' ||
    typeof value.player_id !== 'string' ||
    typeof value.status !== 'string'
  )
    throw new AideError('workspace_request_failed', 'The Softmax API did not describe a workspace.', { detail: value })
  return value as unknown as AideWorkspace
}

export class AideWorkspaceClient {
  private readonly baseUrl: string
  private readonly fetch: typeof fetch

  constructor(options: { baseUrl: string; fetch?: typeof fetch }) {
    this.baseUrl = options.baseUrl.replace(/\/$/, '')
    this.fetch = options.fetch ?? globalThis.fetch.bind(globalThis)
  }

  private async request(path: string, signal?: AbortSignal, method = 'GET', body?: object): Promise<Response> {
    const timeout = AbortSignal.timeout(8000)
    const response = await this.fetch(this.baseUrl + path, {
      method,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      credentials: 'same-origin',
      cache: 'no-store',
      ...(body && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    })
    if (!response.ok) {
      const detail: unknown = response.headers.get('content-type')?.includes('application/json')
        ? await response.json()
        : null
      throw new AideError(
        'workspace_request_failed',
        isObject(detail) && typeof detail.detail === 'string' ? detail.detail : response.statusText,
        { detail },
        response.status
      )
    }
    return response
  }

  /** Inspect this account's workspace without starting compute. */
  async current(signal?: AbortSignal): Promise<AideWorkspace | null> {
    const found: unknown = await (await this.request('/v2/hermes', signal)).json()
    return found === null ? null : workspaceOf(found)
  }

  /** Reuse a running workspace, resume a paused one, or provision for the account's active default player. */
  async ensureRunning(signal?: AbortSignal): Promise<AideWorkspace> {
    const current = await this.current(signal)
    if (current) {
      if (!['stopped', 'stopping', 'suspended'].includes(current.status)) return current
      const response = await this.request(
        '/v2/cogents/' + encodeURIComponent(current.player_id) + '/hermes/lifecycle',
        signal,
        'PUT',
        { desired_state: 'running' }
      )
      return workspaceOf(await response.json())
    }

    const listed: unknown = await (await this.request('/players', signal)).json()
    const active = (Array.isArray(listed) ? listed : []).filter(
      (player): player is { id: string; is_default?: unknown } =>
        isObject(player) && typeof player.id === 'string' && !player.disabled_at
    )
    const player = active.find((candidate) => candidate.is_default === true) ?? active[0]
    if (!player) throw new AideError('player_missing', 'Your account has no active player.')
    await this.request('/v2/cogents', signal, 'POST', { player_id: player.id })
    const response = await this.request('/v2/cogents/' + encodeURIComponent(player.id) + '/hermes', signal, 'PUT', {})
    return workspaceOf(await response.json())
  }

  /** The address of the workspace's AIDE 2 socket for an app. It carries no credential. */
  relayUrl(workspaceId: string, origin: string) {
    const url = new URL(this.baseUrl + '/v2/workspaces/' + encodeURIComponent(workspaceId) + '/aide/2/frontend', origin)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    return url.href
  }

  /**
   * Connects an app to this workspace's cogent. The caller owns the lifetime (`options.signal`) and supplies the
   * credential, which the client sends as the socket's first frame. `prepareUrl`, when given, may replace the
   * address, as for a page that reaches the relay through its own proxy.
   */
  connect(
    workspaceId: string,
    origin: string,
    options: Omit<AideOptions, 'prepareUrl'> & { prepareUrl?: (url: string) => string | Promise<string> }
  ): Aide {
    const url = this.relayUrl(workspaceId, origin)
    const { prepareUrl } = options
    return connectAide({ ...options, prepareUrl: () => (prepareUrl ? prepareUrl(url) : url) })
  }
}
