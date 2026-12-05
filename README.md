# AIDE SDK

The AIDE SDK joins an app a person uses (a game, a music editor, a web page) to that person's cogent, their agent
in their Softmax workspace. The app says what it can sense and what it can do; the cogent watches, asks and acts;
and the person and the cogent talk. This package is the TypeScript client. It has no React, DOM or monorepo
dependency, and no runtime dependencies at all.

**0.5.0 is a breaking release.** It speaks AIDE 2, the protocol in [PROTOCOL.md](PROTOCOL.md). Versions 0.4.x
spoke AIDE 1.0.0, a contract of about forty operations that no longer exists; nothing of that interface remains
(`AideLink`, `link.call`, `RelayError`, sessions, tasks, goals, policies, the message schema). An app written for
0.4 is rewritten against the few calls below.

## The four verbs

| Verb | Direction | What the app does |
| --- | --- | --- |
| **chat** | both ways | Calls `chat.send(text)` and draws `chat.messages`. The SDK does the rest. |
| **act** | cogent to app | Registers an actuator: a name, a description, and a function. |
| **subscribe** | cogent to app | Registers a sensor the SDK pushes while the cogent watches it. |
| **pull** | cogent to app | Registers a sensor the cogent asks for, with arguments, when it wants it. |

That is the whole interface. The frames, the registration (`hello`), reconnection, retries, intervals, batching
and sequence numbers are the SDK's, and [PROTOCOL.md](PROTOCOL.md) describes them. There is no contract file,
schema or generated type besides it.

## Install

```sh
npm install @softmax-universe/aide
```

The package uses the public npm registry. If a project maps the entire `@softmax-universe` scope to GitHub Packages
for other private packages, install the SDK using its public npm tarball URL in that project.

## Connect

```ts
import { connectAide } from '@softmax-universe/aide'

const lifetime = new AbortController()
const aide = connectAide({
  // Asked before every connection, the first and each one after a loss.
  prepareUrl: () => `wss://softmax-api.softmax.com/v2/workspaces/${workspaceId}/aide/2/frontend`,
  credential: () => softmaxCredential(),
  app: { id: 'lmms', name: 'LMMS', version: '1.3.0', kind: 'native' },
  coworld: { id: 'cow_…', league: 'league_…' }, // only for an app that is a coworld's client
  guide: 'LMMS is a music editor. The person arranges tracks; use set_control to turn its knobs.',
  signal: lifetime.signal,
})

aide.onConnection((connection) => showStatus(connection))
// When the app closes:
lifetime.abort()
await aide.closed
```

The client opens one socket at a time, with the subprotocol `aide.2`, and opens another with backoff after every
loss until the signal aborts. `aide.reconnect()` skips the current backoff.

**The credential.** There is one way to prove who the person is: the first frame on the socket,
`{"auth":{"token":"<credential>"}}`. The client sends it on every connection, before anything else, with what
`credential()` returns then, and sends nothing more until the relay binds the socket. It puts no credential in a
header, a cookie or the URL. A page must not hold an account-wide credential, so a page reaches the relay through
its own site's proxy: `prepareUrl` returns the proxy's address, `credential` returns whatever that proxy expects
(a session ticket, or any placeholder if the proxy knows the person by a cookie), and the proxy sends the real
credential frame upstream in its place. If the relay closes the socket with code 1008, `connection.error` has the
kind `unauthorized` and the next connection asks `credential()` again. If `prepareUrl` or `credential` throws, or
there is no credential, the client stops: `connection.socket` becomes `closed` with the error.

`aide.connection` is what a host can show, and `onConnection` is told of each change:

| Member | Meaning |
| --- | --- |
| `socket` | `connecting` until the relay binds a socket and again after each loss; `bound`; `closed` once the lifetime ended. |
| `present` | Whether the cogent is connected. |
| `ready` | Whether the cogent has answered this connection's `hello`: it knows the app, and chat works. |
| `workspace` | `starting`, `paused` or `gone`: what the relay last said when it refused a request for want of a cogent. Absent once the cogent is back. |
| `error` | Why the link is not ready, when it is none of those: a refused credential (`unauthorized`), or a `hello` refused for good, as with the relay's `forbidden`. |

## Actuators: what the cogent can do

```ts
import { AideError } from '@softmax-universe/aide'

aide.actuator({
  name: 'set_control',
  description: 'Set one knob or slider.',
  args: {
    type: 'object',
    properties: { control: { type: 'string' }, value: { type: 'number', minimum: 0, maximum: 1, multipleOf: 0.01 } },
    required: ['control', 'value'],
  },
  async run({ control, value }) {
    const knob = knobs.get(control)
    if (!knob) throw new AideError('not_found', `There is no control named ${control}.`)
    if (!(value >= 0 && value <= 1)) throw new AideError('invalid', 'value is between 0 and 1.')
    await knob.set(value)
    return { control, value } // or nothing
  },
})
```

The SDK answers each `act` by calling `run` with the arguments as the cogent sent them. The schemas go to the
cogent as advice; the SDK does not validate against them, so `run` is the judge of its arguments. To refuse, throw
an `AideError` whose kind is `invalid`, `failed`, `forbidden`, `busy` or `not_found` (a third argument adds to the
error's data, as in `new AideError('busy', 'Rendering.', { retry_after_ms: 500 })`). Anything else thrown is
answered `failed` with its message. An `act` the cogent sends twice under one id is run once.

## Sensors: what the cogent can watch and ask for

```ts
// State: only the newest reading matters.
const transport = aide.sensor({
  name: 'transport',
  description: 'Whether the song is playing, and where the play head is.',
  value: { type: 'object', properties: { playing: { type: 'boolean' }, bar: { type: 'number' } } },
  subscribe: { reports: 'state', minIntervalMs: 250, read: () => ({ playing: song.playing, bar: song.bar }) },
})
song.onTick(() => transport.changed())

// Events: each one matters.
const edits = aide.sensor({
  name: 'user_action',
  description: 'Each change the person makes to the project.',
  subscribe: { reports: 'events', minIntervalMs: 250 },
})
project.onChange((change) => edits.emit({ change: change.kind }))

// Pull: one reading on request, with arguments, for what is too costly to push.
aide.sensor({
  name: 'audio',
  description: 'A rendering of some bars of one mixer channel.',
  pull: {
    args: { type: 'object', properties: { bars: { type: 'array' } }, required: ['bars'] },
    read: async ({ bars }) => ({ ogg: await renderBase64(bars) }),
  },
})
```

A sensor has a subscribe part, a pull part, or both (a cheap outline pushed, the detail pulled). The SDK owns
subscriptions entirely: it answers `subscribe` and `unsubscribe`, keeps the larger of the interval asked and
`minIntervalMs`, numbers the pushes, and drops or keeps subscriptions as the protocol says when the cogent leaves,
returns, or the registration changes. An app does no coalescing of its own.

- **`changed()` is a hint, and the SDK re-reads and compares.** It is cheap and may be called on every frame.
  While the cogent is subscribed the SDK calls `read()` at most once per interval, compares the reading's JSON text
  with the one it last pushed, and pushes only a different one. `read()` is also called once when the cogent
  subscribes, and that reading is pushed at once. With no subscription nothing is read.
- **`emit(event)`** adds an event. Events between two pushes travel together, in order, at most one push per
  interval. The SDK holds at most `buffer` events between pushes (256 unless set), lets the oldest go beyond that,
  and tells the cogent how many in `dropped`. An event emitted while the cogent is not subscribed is not kept.
- **`pull.read(args)`** may be async and slow. It refuses as an actuator does.
- A reading, an event batch or an answer that would not fit in one frame (the binding's `max_message_bytes`) is
  not sent: an `act` or `pull` is answered `too_large`, an event batch is split across pushes, and a single
  reading or event too large for any frame is dropped and reported to `onError`.

`remove()` on what `sensor` and `actuator` return takes it out again. Registering or removing after the connection
is made sends `hello` again by itself; several changes in one turn make one `hello`. While the cogent is away that
`hello` waits until it is back, so that a registration change does not wake a sleeping workspace.

## Chat

```ts
const { chat } = aide

chat.onChange(() => {
  draw(chat.messages) // every message of the thread, in order: { seq, role: 'user' | 'cogent', text, at, asks? }
  drawUnsent(chat.pending) // sent here, not taken by the cogent yet: { id, text, at, error? }
  drawStatus(chat.state) // { busy, activity?, error? }
})
chat.onMessage((message) => {
  if (message.role === 'cogent' && message.asks) highlightQuestion(message) // the next send is its answer
})

await chat.send('Add a drum track', { screen: 'song editor', selection: 'bars 1-4' })
stopButton.onclick = () => chat.cancel()
```

`send` resolves when the cogent has the message, not when it has answered; the answer arrives as messages. The
person's own messages arrive that way too, so two apps open on one thread show the same thing. The SDK does the
rest: it sends `hello` after each binding and each time the cogent comes back, reads the history after each
`hello` and whenever a message number is skipped, and delivers a `send` again under the same id while the
workspace is starting (up to ten minutes, waking early when the cogent arrives), and when the connection fails,
no answer comes in 30 seconds or the relay answers `unavailable` (six tries, backing off). A message sent while
the workspace sleeps is what wakes it. The relay's `paused`, `gone` and `forbidden` are final: the send fails with
that kind.

**Long threads.** The first time the client reads a thread it takes only the newest 200 messages, so opening the
app costs the same whatever the thread's age. After that it reads what was said since the newest message it
holds. When the person scrolls back, `chat.earlier()` loads the page before the oldest message held:

```ts
const more = await chat.earlier() // up to 200 older messages are now at the front of chat.messages
if (!more) hideLoadEarlier() // the thread's first message is held
```

`onChange` fires for an earlier page; `onMessage` does not, being for messages that join the end.

A message that could not be delivered, or that was refused (as when the cogent cannot think now:
`inference_unavailable`), stays in `chat.pending` with its `error`, and `send`'s promise rejects with it.
`chat.retry(id)` sends it again and `chat.discard(id)` drops it. Because the failure is on the pending message, a
`send` whose promise nobody awaits does not become an unhandled rejection.

**The outbox.** Give the client storage and unsent messages survive a reload:

```ts
connectAide({ …, outbox: { storage: localStorage, workspaceId } })
```

`PendingStorage` is the synchronous key-value interface browser `Storage` already satisfies. A message is stored
before its first delivery and removed when the cogent takes it; the next run of the app sends what is left, under
the ids it had, and shows refused ones as failed. Entries are kept under `ide:<workspaceId>:aide2-outbox:`. The
`ide:<workspaceId>:` prefix is the one 0.4 used, so a host that forgets a workspace by that prefix still forgets
these. The last segment is new: 0.4's entries, under `ide:<workspaceId>:aide-outbox:`, held AIDE 1.0.0 requests,
and this client never reads, sends or removes them.

## Workspace access

`AideWorkspaceClient` finds and wakes the account's workspace over the Softmax API. It is HTTP, not AIDE.

```ts
import { AideWorkspaceClient } from '@softmax-universe/aide'

const workspaces = new AideWorkspaceClient({ baseUrl: '/api/observatory', fetch: authenticatedFetch })
// A background read can use current(signal) without waking compute.
const workspace = await workspaces.ensureRunning(signal)
const aide = workspaces.connect(workspace.provisioning_id, location.origin, {
  credential: () => socketCredential(),
  app: { id: 'example-site' },
  signal,
})
```

`connect` is `connectAide` with the workspace's address, `…/v2/workspaces/<id>/aide/2/frontend` under `baseUrl`.
It takes the same options; its optional `prepareUrl(url)` may replace that address.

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
session credential only to the configured Softmax API and rejects HTTP redirects.

The credential never goes to the page. The site's own socket proxy reads it on the server with
`auth.sessionCredential(request)`, opens the relay's socket, and sends `{"auth":{"token":<that credential>}}` as
its first frame in place of whatever first frame the page sent; every later frame it passes on unchanged. This
package does not include such a proxy.

## Native Rust client

> Not ported yet: this client still speaks AIDE 1.0.0. It is being ported to AIDE 2 against the test peer below.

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

The `softmax_aide` package in [nim](nim/) is the AIDE 2 client for a program with a frame loop, such as a game:
open a link, register what the app has, call `pump` every frame, and take what happened. Nothing blocks, nothing
runs on another thread, and the app's procs are called only from inside `pump`. It is only the protocol. The
network is [windy](https://github.com/treeform/windy)'s WebSocket and HTTP requests, which a Polyworld game
already uses.

**0.2.0 is a breaking release.** It speaks AIDE 2 and has the same few calls as the TypeScript client. Nothing of
0.1 remains: `call`, `reply`, `refuse`, sessions, tasks, approvals, clarifications, `surfaceEvent`,
`registerClientGuide`. A program can check `AideProtocol == "2"` when it is compiled.

```nim
import std/json
import softmax_aide

let link = openAide(
  AideApp(id: "example-game", name: "Example", version: "1.0", kind: "game"),
  coworld = AideCoworld(id: "cow_…", league: "league_…"), # only for a coworld's client
  guide = "Example is a board game. Use move to play, and watch board to follow it.")

# An actuator: what the cogent can do. Raise an AideError to refuse.
discard link.actuator("move", "Plays one move.",
  proc(args: JsonNode): JsonNode =
    if not board.free(args{"to"}.getStr):
      raise newAideError("invalid", "That square is not free.")
    board.play(args{"to"}.getStr)
    %*{"turn": board.turn}, # or nil
  args = %*{"type": "object", "properties": {"to": {"type": "string"}}, "required": ["to"]})

# Sensors: a subscribe part (state or events), a pull part, or both.
let position = link.sensor("board", "The position, pushed. One square's past, pulled.",
  subscribe = aideState(250, proc(): JsonNode = board.toJson),
  pull = aidePull(proc(args: JsonNode): JsonNode = board.past(args{"square"}.getStr)))
let moves = link.sensor("moves", "Each move as it is played.", subscribe = aideEvents(250))

while running:
  link.pump()
  for event in link.take():
    case event.kind
    of AideMessageAdded: show(event.message) # seq, role ("user" or "cogent"), text, at, asks
    of AideChatChanged: showWorking(link.chat) # thread, busy, activity, error
    of AideSendFailed: showUnsent(event.pending, event.error)
    of AideConnectionChanged: showStatus(link.status)
    of AideFault: log(event.error.message)
  position.changed() # a hint: cheap, and safe on every frame
  for move in played:
    moves.emit(%*{"to": move})
  if typed.len > 0:
    discard link.send(typed, %*{"screen": "board"}) # the answer, when the cogent's last message asks
```

What the app calls:

| Call | What it is |
| --- | --- |
| `openAide(app, coworld, guide, credential, server, workspaceId, recent)` | Starts a link. Returns at once. |
| `link.actuator(name, description, run, args, returns)` | Registers an actuator. `run(args)` returns a JSON value or nil. |
| `link.sensor(name, description, subscribe, pull, value)` | Registers a sensor, with `aideState(minIntervalMs, read)` or `aideEvents(minIntervalMs, buffer)` as its subscribe part, `aidePull(read, args)` as its pull part, or both. |
| `sensor.changed()`, `sensor.emit(event)` | A state sensor may have changed; an events sensor has an event. |
| `sensor.remove()`, `actuator.remove()` | Takes it out of the registration. |
| `link.send(text, context)`, `link.cancel()` | The person's message (returns its id); stop the cogent's work. |
| `link.messages`, `link.chat`, `link.pending` | The thread's messages in order; thread, busy, activity and error; messages not taken yet. |
| `link.connection`, `link.status` | `socket`, `present`, `ready`, `workspace`, `error`; and the same in words for the person. |
| `link.pump()`, `link.take()`, `link.close()` | Every frame; what happened since the last call; the end. |

Everything else is the link's, inside `pump`: the credential frame and the binding; `hello` after each binding,
each time the cogent comes back, and when the registration changes while the cogent is there (several changes in
one frame make one `hello`); answering `act`, `pull`, `subscribe` and `unsubscribe`, with `too_large` for an answer
over the frame limit and one run for an `act` id sent twice; pushing a state sensor at most once per interval and
only when its reading's JSON text differs, and an events sensor in batches with a `dropped` count; reading the
chat's history after each `hello` and when a message number is skipped; delivering a message again under one id
while the workspace starts (up to ten minutes, at once when the cogent arrives) and when the connection fails, no
answer comes in 30 seconds or the relay answers `unavailable` (six tries, backing off); and opening another
connection, with backoff, after every loss. The relay's `paused`, `gone` and `forbidden` are final for a message:
it comes back as an `AideSendFailed`. The schemas an app gives are advice to the cogent and are not checked here:
`run` and `read` are the judges of their arguments, which arrive as the cogent sent them (an empty object when it
sent none).

Differences from the TypeScript client, all because a frame loop has no promises: `run` and `read` return at once
(a slow reading stalls the frame, so keep them quick); a message that failed is handed back in an event and not
kept for a `retry`; there is no outbox across runs of the program; and `recent` (200 unless set) is how many of a
thread's newest messages the link reads when it first joins it, where the TypeScript client reads them all.

**The credential.** There is no sign-in. `credential` is a proc asked before every connection; left out, it is
`softmaxCredential()`: `SOFTMAX_TOKEN`, or what `softmax login` saved for the server in `SOFTMAX_API_URL`. The link
sends it as the socket's first frame, `{"auth":{"token":"..."}}`, and nothing else until the relay binds; no header
and no URL carries it. Without a credential, or with one Softmax refused, `connection.error` is `unauthorized` and
the link asks again later, so a `softmax login` run meanwhile is picked up. The link looks up the account's
workspace, resumes it when it is stopped, and looks it up again after a loss. It does not create a workspace for
an account without one. For Softmax itself the socket opens on the API's own host, `softmax-api.softmax.com`,
because softmax.com forwards a WebSocket upgrade only when it carries a header or a session cookie; the lookup
still goes through the server `softmax login` names.

**A stand-in relay.** Give a server and a workspace id and nothing is looked up. A server that is a WebSocket
address is the relay itself: the socket opens at `<server>/v2/workspaces/<id>/aide/2/frontend`. In code that is
`openAide(app, server = "ws://127.0.0.1:8787", workspaceId = "ws_local", credential = …)`; for a program already
built, the environment does it:

```sh
SOFTMAX_API_URL=ws://127.0.0.1:8787 SOFTMAX_WORKSPACE_ID=ws_local SOFTMAX_TOKEN=any-credential ./game
```

An `http(s)` server with a workspace id also skips the lookup, and opens the socket where that Softmax server
has it, under `/observatory`.

**windy.** Build with `-d:ssl`. The socket offers the `aide.2` subprotocol, which windy supports since
[treeform/windy#221](https://github.com/treeform/windy/pull/221); its master is what the tests run against. The
socket needs no request header from windy. Two things windy does not do yet, on Linux and macOS, are visible here:

- It does not answer a close frame: it hangs up. A relay that closes with 1008 therefore records a lost socket
  (1006), which is why the peer's `auth_refused` step fails against windy's master while the 27 others pass. With
  the close frame echoed in `windy/http.nim` all 28 pass.
- It does not say with which code a socket closed. So a link cannot tell a refused credential from a relay that
  restarted before binding: its status says the relay closed the connection and suggests `softmax login`, and it
  tries again.

A link does not ping: it learns of a lost connection when the socket closes or a request gets no answer. windy's
native TLS verifies a certificate's chain but not that it belongs to the host asked for. Until windy checks that,
the credential is exposed to anyone who can both intercept the connection and present a certificate a public
authority issued them for another name. Files in `nim/` are under the [MIT License](LICENSE).

## Native Qt client

The `softmax_aide` library in [qt](qt/) is the AIDE 2 client for a C++ program with a Qt event loop. It has the
shape of the TypeScript client above in Qt's idiom: a `QObject` with signals, closures for what the app does, and
`QJsonValue` for what travels. Nothing blocks, and everything happens on the thread the `Aide` lives on. The
network is Qt's (`QWebSocket`, `QNetworkAccessManager`).

```cpp
#include "softmax_aide/Aide.h"
using namespace softmax::aide;

AideOptions options;
options.app = {"lmms", "LMMS", "1.3.0", "native"};
options.guide = "A music editor. ...";
auto* aide = new Aide(options, parent);

aide->addActuator({"set_tempo", "Sets the tempo, in beats a minute.",
    {{"type", "object"}, {"properties", QJsonObject{{"bpm", QJsonObject{{"type", "number"}, {"minimum", 10}, {"maximum", 999}}}}}},
    {}, [song](const QJsonValue& args) -> AideResult {
        const QJsonValue bpm = args.toObject().value("bpm");
        if (!bpm.isDouble()) { return AideResult::refused("invalid", "bpm must be a number."); }
        song->setTempo(bpm.toDouble());
        return QJsonObject{{"bpm", song->tempo()}};
    }});

// Watched: read again, at most every 250 ms, after each `sensorChanged`, and pushed when it differs.
aide->addSensor({"transport", "Whether it plays, and where.",
    AideSubscribe::state(250, [song] { return song->transport(); }), {}, {}});
connect(song, &Song::moved, aide, [aide] { aide->sensorChanged("transport"); });

// Events: each one counts, and those between two pushes travel together.
aide->addSensor({"user_action", "What the person just did.", AideSubscribe::events(250), {}, {}});
aide->sensorEvent("user_action", QJsonObject{{"change", "set"}, {"control", "volume"}});

// Asked for, with arguments, answered now or when the reading is ready.
aide->addSensor({"audio", "Some bars, rendered.", {}, AidePull{{},
    [renderer](const QJsonValue& args, AideReply reply) { renderer->render(args, [reply](const QJsonObject& clip) { reply(clip); }); }}, {}});

aide->open();

AideChat* chat = aide->chat();
connect(chat, &AideChat::changed, view, [=] { view->draw(chat->messages(), chat->pending(), chat->state()); });
connect(aide, &Aide::connectionChanged, view, [=](const AideConnection& connection) { view->setStatus(connection.status); });
chat->send("Make the bass louder");
```

[`Aide.h`](qt/include/softmax_aide/Aide.h) is the whole interface. The app registers actuators and sensors and
draws the chat; everything on the wire is the client's: the credential as the socket's first frame, the binding,
`hello` and when it is sent again (after each binding, when the cogent returns, when the registration changes),
subscriptions with their intervals, deduplication, event buffers and `seq`, the answers to `act`, `pull`,
`subscribe` and `unsubscribe`, the guard against a frame over the relay's limit, the chat's history after every
`hello` and after a skipped message, retries under the same id, and a new connection, with backoff, after every
loss. `AideConnection::status` says where the link is in words for the person.

It does no sign-in. The credential is `SOFTMAX_TOKEN`, or the one `softmax login` saved for the server in
`SOFTMAX_API_URL` (softmax.com unless set); `AideOptions::credential` supplies another. The client looks up the
account's workspace on that server before each connection and wakes it when it is stopped. It does not create a
workspace for an account without one.

It differs from the TypeScript client in three places. A refused credential is asked for again and tried again
with the same backoff as a lost connection, since `softmax login` in a terminal is how a desktop program gets a
new one. Messages that were not delivered are not kept across runs of the program. And there is no
`createWebSocket`: the socket is Qt's.

### Against a local relay

| Variable | Meaning |
| --- | --- |
| `AIDE_RELAY_URL` | A relay to open the socket on in place of Softmax's, as `http(s)://` or `ws(s)://host[:port][/prefix]`. The path `/v2/workspaces/<id>/aide/2/frontend` is added to it. |
| `AIDE_WORKSPACE_ID` | The workspace to connect to. With it, no workspace is looked up or woken. |
| `SOFTMAX_TOKEN` | The credential sent as the first frame: whatever the relay takes. |

With the first two set, a program built on this client asks nothing of Softmax: it connects to
`<AIDE_RELAY_URL>/v2/workspaces/<AIDE_WORKSPACE_ID>/aide/2/frontend` and stays there. That is how to run one against
a stand-in relay on the same machine, and how its tests run against the test peer below:

```sh
AIDE_RELAY_URL=http://127.0.0.1:8787 AIDE_WORKSPACE_ID=ws_local SOFTMAX_TOKEN=anything ./my-app
```

`AideOptions::relay` and `AideOptions::workspaceId` are the same two in code.

### Build and test

With Qt 6 and its WebSockets module, CMake, Node 24 and `npm ci` at the root of this repository (the test peer
needs `ws`):

```sh
cmake -S qt -B qt/build -G Ninja
cmake --build qt/build
ctest --test-dir qt/build --output-on-failure
```

A host adds it with `add_subdirectory(aide-sdk/qt)` and links `softmax_aide`; the tests are built only when `qt/`
is the top project. The sources also take Qt 5.15 (`-DSOFTMAX_AIDE_QT_MAJOR=5`), which CI does not build.

`qt/tests/test_cogent_peer.cpp` starts the test peer below with Node and runs the conventional test app
([`qt/tests/test_app.h`](qt/tests/test_app.h)) through its whole default script. `qt/tests/test_client.cpp` drives
the same peer call by call, through `qt/tests/peer-driver.mjs`, for what that script does not reach: a
registration that changes, which subscriptions it keeps, events nobody watches, a pull answered later, what an
actuator throws, a message or a reading too large for a frame, a workspace that is `paused` or `gone`, retry and
discard, and `close`. `qt/tests/test_workspaces.cpp` checks the workspace lookup and wake against a scripted
platform API in the same process, and what the client makes of a refused credential, an account without a
workspace and options or names it cannot use.

## Runtimes

The core has no DOM, React, cookie, or browser-storage dependency. It uses standard JavaScript APIs:
`WebSocket`, `AbortController`/`AbortSignal`, `TextEncoder`, `crypto.randomUUID`, `performance.now` and timers.
Modern browsers and Node 24+ provide these APIs. Other JavaScript runtimes need equivalent APIs; they are not yet
verified. Native clients in other languages implement the protocol themselves.

The client defaults to the runtime's global `WebSocket`. `createWebSocket` supplies another:

```ts
import WebSocket from 'ws'
import { connectAide } from '@softmax-universe/aide'

const aide = connectAide({ …, createWebSocket: (url, protocol) => new WebSocket(url, protocol) })
```

The factory runs for every connection and must return a connecting text WebSocket implementing `AideWebSocket`
(`addEventListener` for `open`, `message`, `close` and `error`; `send`; `close`).

`onError` receives what an app's closure threw where the protocol has no answer to carry it: a state sensor's
`read` during a push, something too large for a frame, a listener. Without it such an error is thrown again
outside the client's stack, as an uncaught error.

## Build and verify

Node 24 or newer:

```sh
npm ci
npm run typecheck
npm test
npm pack
```

`npm test` packs the release, installs it outside this checkout, typechecks a consumer without DOM libraries, and
runs the installed client against the test peer, once with Node's own WebSocket and once with an injected `ws`
client. It runs the peer's whole default script (a refused credential, a refused handshake, `hello` to a starting
workspace, a lost answer and its retry, history after a dropped connection and after a skipped message, a
question and its answer, cancel, subscriptions with their intervals, deduplication, batching and overflow, pulls,
every error kind, an unknown method, an over-size answer), then the outbox across two runs of the app, local
`too_large`, `paused` and `gone`, retry and discard, and registration changes. It then checks the website sign-in
helper and the workspace client against a scripted platform API. None of this needs the network beyond the npm
registry for the install step. The peer is a protocol fixture, not a workspace: these tests do not establish
hosted authentication or model work.

> The commands below are for the native clients, which are not ported yet. They start
> `tests/system/relay-peer.mjs`, the AIDE 1.0.0 peer this release removes, so they fail until each client is ported.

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
nim r --path:src --path:../../windy/src tests/test_cogent_peer.nim
nim r --path:src --path:../../windy/src tests/test_link_scenarios.nim
```

The Nim client is ported: these start `tests/system/cogent-peer.mjs`. `test_cogent_peer.nim` runs the peer's
default script against the test app written in Nim (`nim/tests/test_app.nim`), and `test_link_scenarios.nim`
drives the peer as a module (`nim/tests/link_scenarios.mjs`) through what the script does not reach.

`rust/tests/native_auth.rs` checks sign-in and the workspace lifecycle against a scripted platform API.
`rust/tests/relay_peer.rs` starts the peer below with Node and drives the Rust client through it.

## One test peer for every client

[`tests/system/cogent-peer.mjs`](tests/system/cogent-peer.mjs) plays the relay and the cogent for every client's
tests, and for the tests of apps built on them: a real WebSocket server on a loopback port that follows
[PROTOCOL.md](PROTOCOL.md), fetches nothing and reads no contract. Imported, it is driven call by call
(`act`, `pull`, `subscribe`, `say`, `setPresent`, …). Run as a program, it runs a default script that exercises
every part of the protocol against a conventional test app and prints a step-by-step report, for a test in any
language to assert on. [`tests/system/README.md`](tests/system/README.md) documents both interfaces, the test app
and the script.

## Origin and publication

The TypeScript client was first extracted from `softmax-universe/softmax` revision `c1aca35df0`, as a client of
AIDE 1.0.0, and rewritten for AIDE 2 in 0.5.0. Softmax licenses the TypeScript SDK implementation under the
[MIT License](LICENSE).
