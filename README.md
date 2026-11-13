# AIDE TypeScript SDK

A standalone TypeScript client for the Softmax-hosted AIDE 1.0.0 relay. The Softmax frontend consumes this package through
its public entry point. It has no React, IDE, Observatory, or monorepo dependency.

This initial extraction owns the WebSocket connection, request correlation, bounded retries with stable request IDs,
validated responses and notifications, user-message schemas, and the persistent chat outbox. It preserves the current
frontend's protocol and storage format. The host owns sign-in, workspace selection, chat presentation, and permission
checks on the server. This package does not grant access to a workspace.

## Runtimes

The core has no DOM, React, cookie, or browser-storage dependency. It uses standard JavaScript APIs:
`WebSocket`, `AbortController`/`AbortSignal`, `TextEncoder`, `crypto.randomUUID`, and timers.
Modern browsers and Node 24+ provide these APIs. Other JavaScript runtimes need equivalent APIs; they are not yet
verified. Native clients in other languages can implement the relay protocol, but cannot directly import TypeScript.

`AideLink` defaults to the runtime's global `WebSocket`. Its optional fourth argument supplies a socket factory:

```ts
import WebSocket from 'ws'
import { AideLink } from '@softmax-universe/aide'

const link = new AideLink(prepareUrl, lifetime.signal, handlers, (url, protocol) => new WebSocket(url, protocol))
```

The factory runs on every reconnect and must return a connecting text WebSocket implementing `AideWebSocket`.
Authentication remains host-owned; changing the socket implementation does not grant workspace access.
The outbox accepts a host-provided `PendingStorage` implementation. Browser `localStorage` already satisfies it;
non-browser hosts can supply their own synchronous key/value storage with the same durability requirements.

## Connect

```ts
import { AideLink } from '@softmax-universe/aide'

const lifetime = new AbortController()
const link = new AideLink(
  // Return the authorized WebSocket address for this workspace on every reconnect.
  async () => authorizedWorkspaceUrl,
  lifetime.signal,
  {
    onNotification: notification => renderNotification(notification),
    onBound: () => refreshConversation(), // Pushes may have been missed while disconnected.
    onLost: error => showConnectionState(error),
    onGone: () => forgetRetiredWorkspace(),
    onRetry: (requestId, refusal) => showDeliveryState(requestId, refusal),
  },
)
const running = link.run()
const { session } = await link.call('session.open', {
  client: { id: 'example-site', kind: 'web' },
  scope: { scope: 'workspace', coworld: null, league: null },
})
await link.call('chat.send', {
  session_id: session.id,
  messages: [{ role: 'user', content: 'Hello' }],
  scope: { scope: 'workspace', coworld: null, league: null },
  context: {},
})
// Unmount: abort the lifetime and await running; handle connection failures in the host.
lifetime.abort()
await running
```

The URL uses `ws:` or `wss:` and the client negotiates `aide.1.0.0`. No account credential belongs in the URL.
A browser WebSocket cannot supply an arbitrary Authorization header. Use the supported authenticated gateway or a
server adapter; do not expose an account-wide credential to page JavaScript.

A successful `chat.send` response reports acceptance, not completed model execution. Read state/history after every
binding and use notifications to refresh sooner. Transport errors can have an unknown outcome: retries reuse the
original ID. `outbox` retains messages across reloads; the host must retain before dispatch and remove on acceptance.
The `ide:` storage prefix is retained because existing installed frontends already use it.

The initial `call` interface validates result shapes but accepts an object for parameters, matching the extracted
consumer. Request-specific generated types, arbitrary-site OAuth grants, and the standalone Orbi UI remain delivery
work. Reverse browser-control requests return `unsupported` until the site-capability phase.

## Build and verify

Node 24 or newer:

```sh
npm ci
npm run typecheck
npm test
npm pack
```

The installed-package test packs the release, installs it outside this checkout, typechecks without DOM libraries,
and exercises a real WebSocket peer with both native Node WebSocket and an injected `ws` client:
failed-handshake recovery, binding, notifications, rejected requests, interrupted delivery and retry identity. The peer is a protocol fixture,
not an AIDE workspace; this test does not establish hosted authentication or model execution.

## Origin and publication

Extracted from `softmax-universe/softmax` revision `c1aca35df0`, from
`packages/softmax-ide/lib/relay/{aide,agent-contract}.ts`. OpenAI message schemas retain their upstream license in
`OPENAI-LICENSE.txt`. This repository is initially private; no public distribution or license grant is implied.

The full first delivery milestone additionally requires the current frontend and an independently installed Orbi demo
to sign in and complete a retained conversation against a real workspace. Passing package checks alone is insufficient.
