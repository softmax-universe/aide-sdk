# AIDE TypeScript SDK

A standalone TypeScript client for the Softmax-hosted AIDE 1.0.0 relay. The Softmax frontend consumes this package through
its public entry point. It has no React, IDE, Observatory, or monorepo dependency.

This initial extraction owns the WebSocket connection, request correlation, bounded retries with stable request IDs,
validated responses and notifications, answers to AIDE's own requests, user-message schemas, and the persistent chat
outbox. It preserves the current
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
work.

## Scope

A scope is `{ scope: 'workspace', coworld: null, league: null }` or `{ scope: 'coworld', coworld, league }`.
`session.open` declares the new session's scope, and every session returns it as `scope`. AIDE alone sets it after
that: a `workspace` session can be bound once to a Coworld through `session.page`. Requests that name a session,
request or task do not send it. Other requests do; on `state.list` it is an optional filter. Notifications and message
records carry it as an optional field, because earlier runtimes leave it out.

`session.open` accepts an optional `source`: `'user'` for a person's chat (the default) or `'surface'` for a session
whose messages the frontend writes itself. The session returns it as `source`.

## Requests from AIDE

AIDE also makes requests of the frontend. Pass a handler for each one the host supports in `onRequest`:

```ts
const link = new AideLink(prepareUrl, lifetime.signal, {
  ...handlers,
  onRequest: {
    // Take the question now; send the answer later, or never.
    'clarification.request': ({ prompt, scope }, id) => {
      showQuestion(prompt, answer => link.call('clarification.response', { request_id: id, answer, scope }))
      return { accepted: true }
    },
    // Apply an action AIDE asks of this frontend's own state. The keys of `data` are the host's to define.
    'surface.act': ({ data }) => ({ data: applyAction(data) }),
    // Deploy policy source AIDE wrote. Never run it in the page.
    'policy.create': async ({ name, blob }) => ({ name, version: await deployPolicy(name, blob.text) }),
  },
})
```

| Request | Params | Result |
| --- | --- | --- |
| `surface.act` | `{ scope, data }` | `{ data }`, where `{}` means nothing to say |
| `clarification.request` | `{ prompt, scope, session_id? }` | `{ accepted: true }` |
| `policy.create`, `policy.update` | `{ name, scope, blob: { kind: 'text', text } }` | `{ name, version }` |

A handler returns the result or throws a `RelayError` whose `kind` is the refusal: `forbidden` when the user
declines, `conflict` for a `policy.create` of a held name, `not_found` for a `policy.update` of an unknown one.
A request without a handler is answered `unsupported`, as are the browser-control requests (`browser.snapshot`,
`browser.act`), which this client does not offer. Any other error a handler throws is answered as an internal error
and thrown again for the host to see.

The frontend reports changes in its own state with `link.call('surface.event', { scope, data })`, which resolves to
AIDE's `{ data }`. Coalesce frequent observations: each one counts toward the relay's 128 pending requests.

Clarification questions that arrive this way never appear in a session's `pending` list and hold no work. The
`clarification` kind of pending input is deprecated; a frontend still answers one it receives with `input.respond`.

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
failed-handshake recovery, binding, notifications, rejected requests, answered and refused requests from AIDE,
interrupted delivery and retry identity. The peer is a protocol fixture,
not an AIDE workspace; this test does not establish hosted authentication or model execution.

## Task and goal records

The relay validates work records against the canonical AIDE AsyncAPI before forwarding them. The SDK keeps all record fields in snapshots and upserts, including fields added after the SDK was built. Helpers such as `changedWork` interpret a relay notification and assume its record has passed that validation. Validate data from other sources, such as browser storage, at the host's input boundary.

Run `npm run generate:work-types` to compile the public AsyncAPI Task and Goal schemas with `json-schema-to-typescript`. When developing alongside an unpublished contract update, pass the canonical file from its branch with `npm run generate:work-types -- /path/to/asyncapi.json`. Package builds use the generated declarations and need no schema download.

## Origin and publication

Extracted from `softmax-universe/softmax` revision `c1aca35df0`, from
`packages/softmax-ide/lib/relay/{aide,agent-contract}.ts`. It follows the published AIDE 1.0.0 contract
(`workspaces/web/docs/public/static/aide/1.0.0/` in that repository) as of revision `f4900b7604`. OpenAI message schemas retain their upstream license in
`OPENAI-LICENSE.txt`. This repository is initially private; no public distribution or license grant is implied.

The full first delivery milestone additionally requires the current frontend and an independently installed Orbi demo
to sign in and complete a retained conversation against a real workspace. Passing package checks alone is insufficient.
