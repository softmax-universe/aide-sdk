# AIDE TypeScript SDK

A standalone TypeScript client for the Softmax-hosted AIDE 1.0.0 relay. The Softmax frontend consumes this package through
its public entry point. It has no React, IDE, Observatory, or monorepo dependency.

The SDK discovers and starts the account's workspace and connects to its AIDE relay. It handles chat delivery,
reconnection, typed notifications and persistent pending messages. The application owns presentation and the platform
authorizes requests.

## Install

```sh
npm install @softmax-universe/aide
```

The package uses the public npm registry. If a project maps the entire `@softmax-universe` scope to GitHub Packages
for other private packages, install the SDK using its public npm tarball URL in that project.

## Website sign-in

An external website can mount the Node server entry's fetch handler at `/softmax-cogent`. Send the browser to
`/softmax-cogent/sign-in?return=/` to sign in. The handler redirects through Softmax approval, verifies the
browser's state cookie, exchanges the one-time code server-side, and redirects back with an encrypted HttpOnly
session cookie. The popup flow accepts `popup=1` and signals the existing site's BroadcastChannel. Signing out uses
a same-origin POST to `/softmax-cogent/sign-out`. Softmax must already allow the website's callback origin.

```ts
import { createAideWebsiteAuth } from '@softmax-universe/aide/server'

const auth = createAideWebsiteAuth({ origin: websiteOrigin, secret: websiteSessionSecret })
// In the website's server route:
const response = await auth.handle(request)
if (response) return response
```

Use `auth.workspaceClient(request)` in a website server route. On a signed-out request it returns
`{ kind: 'sign-in-required', signInUrl }`; redirect the browser there on a sign-in action. A signed-in request returns
`{ kind: 'signed-in', client }`. Call `client.current()` or `client.ensureRunning()` directly. This client sends the
session credential only to the configured Softmax API and rejects HTTP redirects. A site that already authenticates its
own relay proxy can still use the server-only `auth.sessionCredential(request)`. First-party apps such as Play reuse their
Foundation session and supply its authenticated fetch and WebSocket preparation.

## Workspace access

```ts
import { AideWorkspaceClient } from '@softmax-universe/aide'

const workspaces = new AideWorkspaceClient({ baseUrl: '/api/observatory', fetch: authenticatedFetch })
// A background read can use current(signal) without waking compute.
const workspace = await workspaces.ensureRunning(signal)
const link = workspaces.link(workspace.provisioning_id, location.origin, authorizeSocketUrl, signal, handlers)
const running = link.run()
```

## Native Rust client

The `softmax-aide` crate in [rust](rust/) implements the native AIDE WebSocket client. Its default
`native-auth` feature adds browser sign-in through a state-bound loopback callback, account lookup and workspace
provisioning and resume. A relay-only application can disable the default features.

```rust
let endpoints = softmax_aide::Endpoints::default();
let http = reqwest::Client::new();
let token = softmax_aide::sign_in::browser_sign_in(&http, &endpoints, open_browser).await?;
let workspace = softmax_aide::workspace::ensure_running(&http, &endpoints, &token).await?;
let (link, mut events) = softmax_aide::aide::connect(&endpoints, &token, &workspace.id).await?;
```

The application opens the browser and owns credential storage, session selection and the reconnect policy. Use
`workspace::current` for a passive lookup. `aide::connect` returns after binding the socket; the receiver delivers
notifications, requests and disconnection. Reconnect and reread session state after a disconnection.

The native implementation was extracted from [pomme-softmax at 3f5514e](https://github.com/softmax-universe/pomme-softmax/tree/3f5514ec733b7e4f0e6ca62b1bf2ba1a48d6de71/pomme-softmax).
Files in `rust/` retain the source crate's [GPL-3.0-or-later license](rust/LICENSE). They are excluded from the npm package.

## Native Nim client

The `softmax_aide` package in [nim](nim/) is the AIDE client for a program with a frame loop, such as a game: open a
link, call `pump` every frame, and take what arrived. Nothing blocks and nothing calls back. It is only the protocol.
The network is [windy](https://github.com/treeform/windy)'s WebSocket and HTTP requests, which a Polyworld game
already uses.

```nim
import softmax_aide

let link = openAide(softmaxCredential())
while running:
  link.pump()
  for event in link.take():
    case event.kind
    of AideBound: discard link.sessionOpen(openId, AideScope(), "example-game", "game")
    of AideNotification: show(event.name, event.data)
    of AideRequest: link.refuse(event.id, "unsupported", "Not offered here.")
    else: discard
```

There is no sign-in. `softmaxCredential()` is the credential `softmax login` saved for the server in
`SOFTMAX_API_URL`, or `SOFTMAX_TOKEN`. The link looks up the account's workspace, resumes it when it is stopped,
binds the relay, and opens another connection after every loss; `status` says where it is in words for the player.
It does not create a workspace for an account without one. A call returns its request id, and its `AideResult` or
`AideRefusal` arrives under that id. Pass the same id again after a `closed` or `timeout` refusal to learn what
became of the first.

Build with `-d:ssl`. The socket offers the `aide.1.0.0` subprotocol, as every AIDE client does, which windy
supports on each of its platforms since [treeform/windy#221](https://github.com/treeform/windy/pull/221). It sends
no request header, because a browser could not: the client says who it is in the socket's first frame,
`{"auth": {"token": "..."}}`, and the relay binds the connection after it. For Softmax itself the socket opens on
the API's own host, `softmax-api.softmax.com`, because softmax.com forwards a WebSocket upgrade only when it carries
a header or a session cookie; the workspace lookup still goes through the server `softmax login` names. A link does
not ping: like
the TypeScript client, it learns of a lost connection when the socket closes or a call times out. Files in `nim/` are
under the [MIT License](LICENSE).

windy's native TLS verifies a certificate's chain but not that it belongs to the host asked for. Until windy
checks that, the credential is exposed to anyone who can both intercept the connection and present a certificate a
public authority issued them for another name.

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
Each connection uses the authenticated gateway or the server-side credential.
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
`session.open` may declare the new session's scope; without one the session is about no Coworld. Every session
returns its scope as `scope`, and AIDE alone changes it after that: it can bind a `workspace` session to a Coworld once,
and pushes the session's new record. Requests that name a session, request or task do not send it. On `state.list` it
is an optional filter. Notifications and message records carry it as an optional field, because earlier runtimes leave
it out.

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

The native crate, with Rust through `rustup` and the same `npm ci`:

```sh
cd rust
cargo test --locked
cargo test --locked --no-default-features
cargo clippy --locked --all-targets -- -D warnings
cargo fmt --check
```

`rust/rust-toolchain.toml` names the Rust release these run with, here and in CI; `rustup` installs it on first use.

The Nim client, with Nim 2.2, the same `npm ci`, and a windy checkout beside this repository:

```sh
cd nim
nim r --path:src --path:../../windy/src tests/test_workspaces.nim
nim r --path:src --path:../../windy/src tests/test_relay_peer.nim
```
The Qt client, for C++ programs with a Qt event loop, with Qt 6 (or 5.15) and its WebSockets module, CMake, and
the same `npm ci`:

```sh
cmake -S qt -B qt/build
cmake --build qt/build
ctest --test-dir qt/build --output-on-failure
```

A host adds it with `add_subdirectory(aide-sdk/qt)` and links `softmax_aide`. Like the Nim client it is only the
protocol: the network is Qt's (`QWebSocket`, `QNetworkAccessManager`), and it does no sign-in. It uses the
credential `softmax login` saved, finds the account's workspace, wakes it when stopped, and reports through
signals (`bound`, `lost`, `answered`, `refused`, `notified`, `requested`).

`rust/tests/native_auth.rs` checks sign-in and the workspace lifecycle against a scripted platform API.
`rust/tests/relay_peer.rs` starts the peer below with Node and drives the Rust client through it, and
`nim/tests/test_relay_peer.nim` does the same for the Nim client, and `qt/tests/test_relay_peer.cpp` for the Qt client.

## One relay peer for every client, held to the published contract

`tests/system/relay-peer.mjs` is the scripted relay every client's tests connect to. It validates every frame a client
sends, and every frame it sends itself, against the
[published AIDE contract](https://softmax.com/docs/static/aide/1.0.0/asyncapi.json). A request or an answer outside
the contract fails the test of the client that sent it. The only frames it sends unvalidated are task and goal
records carrying fields newer than the contract, which both clients must keep.

This repository keeps no copy of the contract, so there is nothing to drift: the peer fetches it from softmax.com
when it starts, so these tests need the network. AIDE 1.0.0 changes in place, and the test workflows also run daily, so
a published change that either client no longer meets fails that client's tests without waiting for a pull request.
When developing alongside an unpublished contract update, set `AIDE_CONTRACT=/path/to/asyncapi.json`.

The peer asks `surface.pull` only when `RELAY_PEER_PULLS=1`, which a client's test sets when the client answers
pulls: a reading of rows 1 to 3 of a sensor, and one of all of it, which is over the message limit and must come
back as `too_large`. The Qt client's test sets it. A contract that does not define `surface.pull` has no pull to
ask, so against one the peer asks none and the test prints `NOT COVERED` in place of failing.

## Task and goal records

The relay validates work records against the canonical AIDE AsyncAPI before forwarding them. The SDK keeps all record fields in snapshots and upserts, including fields added after the SDK was built. Helpers such as `changedWork` interpret a relay notification and assume its record has passed that validation. Validate data from other sources, such as browser storage, at the host's input boundary.

Run `npm run generate:work-types` to compile the public AsyncAPI Task and Goal schemas with `json-schema-to-typescript`. When developing alongside an unpublished contract update, pass the canonical file from its branch with `npm run generate:work-types -- /path/to/asyncapi.json`. Package builds use the generated declarations and need no schema download.

## Origin and publication

Extracted from `softmax-universe/softmax` revision `c1aca35df0`, from
`packages/softmax-ide/lib/relay/{aide,agent-contract}.ts`. It follows the published AIDE 1.0.0 contract
(`workspaces/web/docs/public/static/aide/1.0.0/` in that repository) as of revision `f4900b7604`. Softmax licenses the TypeScript SDK implementation under the [MIT License](LICENSE).
The embedded OpenAI message schemas and their generated declarations retain the [Apache License 2.0](OPENAI-LICENSE.txt).
Both license files ship in the npm package.

The full first delivery milestone additionally requires the current frontend and an independently installed Orbi demo
to sign in and complete a retained conversation against a real workspace. Passing package checks alone is insufficient.
