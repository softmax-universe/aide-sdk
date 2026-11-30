import { z } from 'zod'
import { AideLink, RelayError, type AideWebSocketFactory } from './aide'

const workspace = z.object({
  provisioning_id: z.uuid(),
  player_id: z.string(),
  status: z.enum(['provisioning', 'ready', 'failed', 'resetting', 'stopping', 'stopped', 'suspended']),
  backend: z.string(),
  connected: z.boolean(),
  can_stop: z.boolean(),
  can_reset: z.boolean(),
  detail: z.string(),
})
export type AideWorkspace = z.infer<typeof workspace>

const players = z.array(
  z.object({ id: z.string(), disabled_at: z.string().nullable().optional(), is_default: z.boolean().optional() })
)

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
      const message = z.object({ detail: z.string() }).safeParse(detail)
      throw new RelayError(
        'workspace_request_failed',
        message.success ? message.data.detail : response.statusText,
        response.status,
        detail
      )
    }
    return response
  }

  /** Inspect this account's workspace without starting compute. */
  async current(signal?: AbortSignal): Promise<AideWorkspace | null> {
    const response = await this.request('/v2/hermes', signal)
    return workspace.nullable().parse(await response.json())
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
      return workspace.parse(await response.json())
    }

    const active = players
      .parse(await (await this.request('/players', signal)).json())
      .filter((player) => !player.disabled_at)
    const player = active.find((candidate) => candidate.is_default) ?? active[0]
    if (!player) throw new RelayError('player_missing', 'Your account has no active player.')
    await this.request('/v2/cogents', signal, 'POST', { player_id: player.id })
    const response = await this.request('/v2/cogents/' + encodeURIComponent(player.id) + '/hermes', signal, 'PUT', {})
    return workspace.parse(await response.json())
  }

  relayUrl(workspaceId: string, origin: string) {
    const url = new URL(
      this.baseUrl + '/v2/workspaces/' + encodeURIComponent(workspaceId) + '/aide/1.0.0/frontend',
      origin
    )
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    return url.href
  }

  /** Scope each reconnect to the session that opened this chat. The caller owns the link lifetime. */
  link(
    workspaceId: string,
    origin: string,
    prepareUrl: (url: string) => Promise<string>,
    signal: AbortSignal,
    handlers: ConstructorParameters<typeof AideLink>[2],
    createWebSocket?: AideWebSocketFactory
  ): AideLink {
    const url = this.relayUrl(workspaceId, origin)
    return new AideLink(() => prepareUrl(url), signal, handlers, createWebSocket)
  }
}
