# The AIDE 2 test peer

`cogent-peer.mjs` is the other end of an AIDE 2 client, for tests: the relay and the cogent in one Node process,
on a real WebSocket server on a loopback port. It implements [PROTOCOL.md](../../PROTOCOL.md) and nothing else. It
reads no contract, fetches nothing and needs no network. It is not a workspace: a test against it says nothing
about hosted authentication or about what a model does.

It is used by this package's own test (`installed-client.mjs`), by the tests of the Rust, Nim and Qt clients, and
by the tests of applications built on them. Its two interfaces below, the test registration and the default script
are what those tests depend on; change them only together with the tests.

It needs Node 24 or newer and `npm ci` at the root of this repository (for the `ws` package).

## What it does as a relay

- Serves `ws://127.0.0.1:<port><any prefix>/v2/workspaces/<any id>/aide/2/frontend`. Any other path is refused
  with HTTP 404, and an upgrade that does not ask for exactly the subprotocol `aide.2` (a list that holds it
  included) with HTTP 400.
- Waits for the app's first frame, which must be exactly `{"auth":{"token":"<non-empty string>"}}`. It closes the
  socket with code 1008 if the first frame is anything else, if the token is empty, if a token was required and
  this is not it, or if no frame comes within the time limit (2000 ms unless set). It reads no header, cookie or
  URL parameter.
- Then sends `{"binding":{"frontend_id":"<uuid>","version":"2","max_message_bytes":1048576}}` and, at once,
  `{"jsonrpc":"2.0","id":"<uuid>","method":"aide.presence","params":{"present":<whether the cogent is there>}}`. It sends
  `aide.presence` again each time the test moves the cogent away or back.
- Once bound, closes a socket that sends a binary frame with code 1003 and one that sends a frame over
  `max_message_bytes` with 1009, and drops a text frame that is not one JSON object.
- While the cogent is away it refuses every frame the app sends, whatever it is, under the frame's `id`, with
  `{"code":-32000,"message":"...","data":{"code":"starting","retry_after_ms":2000}}` (or `paused` or `gone`, without
  `retry_after_ms`, when the test says so); a frame with no `id` is dropped. A test can also have it refuse one frame
  with any of the relay's kinds, `forbidden` and `unavailable` included, while the cogent is there.
- It plays both ends in one process, so the wrapper the relay puts around frames to and from the cogent
  (`frontend_id`, `trace_context`) and the frame `frontend.closed` do not exist here.

## What it does as a cogent

It keeps one thread, `thread_test`, and answers the app's requests:

| Request | Answer |
| --- | --- |
| `hello` | `{ "chat": { "thread": "thread_test", "last_seq": <n>, "busy": <bool> } }`. `invalid` without `app.id`. |
| `chat.send` | Adds the message to the thread and answers `{ thread, seq }`, then pushes it to every bound app as `chat.message`. The same `id` again gets the first answer and adds nothing. `invalid` without `text`. |
| `chat.history` | `{ thread, messages, more, busy }` for `after_seq` (default 0) and `limit` (default and at most 200). |
| `chat.cancel` | `{ "cancelled": <whether it was busy> }`; if it was, then `chat.state` with `busy: false`. |
| anything else | The error `unsupported`. |

A request that names a `thread` other than `thread_test` is answered `not_found`. It does not send `subscribe`
after a `hello` by itself: the test, or the default script, subscribes when it wants to.

## As a module

```js
import { startCogentPeer } from './cogent-peer.mjs'

const peer = await startCogentPeer()
// ... start the app with peer.url() ...
await peer.hello()
const answer = await peer.act('set_volume', { level: 0.8 })
await peer.close()
```

`startCogentPeer(options)` resolves to the peer once it listens. Options, all optional:

| Option | Default | Meaning |
| --- | --- | --- |
| `port` | `0` | The loopback port; 0 takes a free one. |
| `token` | none | The only credential taken. Without it any non-empty token is taken. |
| `authTimeoutMs` | `2000` | How long a socket may stay silent before it is closed with 1008. |
| `maxMessageBytes` | `1048576` | The binding's limit. |
| `present` | `true` | Whether the cogent is there when an app binds. |
| `refuseHandshakes` | `[]` | Which upgrade attempts, counted from 1, are refused with HTTP 503. |
| `thread` | `'thread_test'` | The thread's id. |
| `timeoutMs` | `5000` | How long each wait below lasts, unless the call says otherwise. |
| `script` | none | `'default'` runs the default script (below) and sets `token: 'test-credential'`, `present: false` and `refuseHandshakes: [2]`. |

The methods act on the app bound most recently, and wait for one if none is bound. Each wait rejects with an
`Error` that says what it waited for.

| Member | What it does |
| --- | --- |
| `port`, `url(workspaceId = 'ws_test')` | The port, and the address an app connects to. |
| `bound({ timeoutMs })` | Resolves with the connection record of the next binding not yet handed out. |
| `hello({ timeoutMs, from })` | Resolves with the next `hello` not yet handed out, as a received entry (below). The peer has answered or refused it already. |
| `act(actuator, args, { id, timeoutMs })` | Sends `act` and resolves with the app's answer frame: it has `result` or `error`. |
| `pull(sensor, args, { id, timeoutMs })` | The same for `pull`. |
| `subscribe(sensor, intervalMs, { id, timeoutMs })`, `unsubscribe(sensor, …)` | The same for `subscribe` and `unsubscribe`. |
| `request(method, params, { id, timeoutMs })` | The same for any method, such as one the app does not know. |
| `notify(method, params)` | Sends the app a frame, under an `id` of its own, that the peer expects no answer to. |
| `senses(sensor)` | Every `sense` received for that sensor so far, oldest first, as received entries. |
| `sense(sensor, { timeoutMs, from })` | Resolves with the next `sense` for that sensor not yet handed out. |
| `say(text, { asks, push })` | Adds a cogent message to the thread and pushes it as `chat.message`; with `asks: true` it is a question. With `push: false` it is added and not pushed, as when the app was away or a push was lost. Returns the message. |
| `setChatState({ busy, activity, error })` | Sends `chat.state`. |
| `setPresent(present, { as })` | The cogent leaves (`false`) or comes back (`true`): sends `aide.presence`. While it is away, every frame is refused as `as`: `'starting'` (the default), `'paused'` or `'gone'`. |
| `closeApp(code = 1012)` | Closes the app's socket. |
| `refuseNext(kind = 'starting', { method, retryAfterMs })` | The relay refuses the app's next request (the next one of `method`, when given) with that kind (`starting`, `paused`, `gone`, `forbidden`, `unavailable`, or any other string), though the cogent is there. |
| `loseNextAnswer(method)` | The cogent does the app's next request (of `method`, when given) and the socket closes with 1012 in place of the answer. |
| `waitFor(predicate, { timeoutMs, from, what })` | Resolves with the oldest received entry not yet handed out for which `predicate(frame, entry)` is true, now or when it arrives. |
| `until(read, { timeoutMs, what })` | Calls `read` every 10 ms and resolves with what it returns once that is not `undefined`, `null` or `false`. |
| `mark()` | The number of entries received so far; pass it as `from` to consider only what arrives after. |
| `received` | Everything apps sent after their credential, oldest first. |
| `connections` | One record for each socket accepted: `{ index, path, testClient, token, bound, closeCode, hello }`. `token` is the first frame's credential or null, `closeCode` is null while the socket is open, then the code the relay closed it with or, when the app closed it, the app's code, `hello` is the newest registration, `testClient` is the upgrade's `x-aide-test-client` header or null. |
| `thread` | `{ id, busy, messages }`, the cogent's side of the chat. |
| `state` | `{ handshakes, refusedHandshakes, effects }`: upgrade attempts, how many were refused with 503, and how many `chat.send` requests added a message. |
| `report()` | The report described under the program, as an object. |
| `scriptDone` | With `script: 'default'`: resolves with the report when the script has ended. |
| `close()` | Ends every socket and stops listening. |

A received entry is `{ connection, at, frame }`: the index of the connection, milliseconds since the peer started,
and the frame as parsed. It also has `refused: '<kind>'` when the relay refused the frame, `dropped: true` for a
frame with no `id` sent while the cogent was away, `effect: true` on a `chat.send` that added a message, and `unasked:
true` on an answer to a request the peer did not make. A text frame that is not a JSON object is recorded as
`{ "unreadable": "<text>" }` with `dropped: true`. A frame handed out by one wait is not handed out by another.

## As a program

```sh
node tests/system/cogent-peer.mjs
```

Standard output carries one JSON object per line, in this order:

1. `{"port":<n>}`, once the peer listens. Connect the app to
   `ws://127.0.0.1:<n>/v2/workspaces/<any id>/aide/2/frontend`.
2. `{"done":true,"ok":<bool>}`, when the default script has ended, whether it passed or not. A test waits for this
   line before it closes the peer's standard input. It is not printed with `PEER_SCRIPT=none`.
3. The report, when standard input reaches its end. The peer then exits, with status 0 if the report's `ok` is
   true and 1 if not.

Standard input carries nothing: its end is the only signal. Closing it before line 2 ends the script where it
stands; the steps not finished are in the report as failed.

The report:

```json
{
  "ok": true,
  "steps": [{ "name": "auth_refused", "ok": true, "detail": { "token": "wrong-credential", "closeCode": 1008 } }],
  "handshakes": 3,
  "refusedHandshakes": 1,
  "effects": 3,
  "connections": [{ "index": 0, "path": "/v2/workspaces/ws_test/aide/2/frontend", "testClient": null, "token": "wrong-credential", "bound": false, "closeCode": 1008, "hello": null }],
  "thread": { "id": "thread_test", "busy": false, "messages": [{ "seq": 1, "role": "user", "text": "Hello", "at": "2026-12-04T19:02:11.000Z" }] },
  "received": [{ "connection": 1, "at": 1034, "frame": { "jsonrpc": "2.0", "id": "…", "method": "hello", "params": {} }, "refused": "starting" }]
}
```

`steps` lists every step of the default script in order. A step has `ok`; a failed one has `error`, a sentence
saying what was wrong, or `"not run"`; some have `detail`. `ok` at the top is true when every step passed. A test
asserts `ok`, prints the failed steps, and compares its own list of chat messages with `thread.messages`.

Environment:

| Variable | Meaning |
| --- | --- |
| `PEER_SCRIPT` | `default` (the default), or `none` to run no script: the peer then takes any non-empty token, has the cogent present, and only answers. The report's `steps` is empty. |
| `PEER_PORT` | The port to listen on. Default: a free one. |
| `PEER_AUTH_TIMEOUT_MS` | The limit for the first frame. Default 2000. |
| `PEER_TIMEOUT_MS` | How long each step of the script waits for the app. Default 5000. |
| `PEER_TOKEN` | The only credential taken. Default: `test-credential` with the default script, any with none. |

## The test app

The default script drives a conventional test app, which every client's test writes with that client. It is driven
through its own actuators, so it needs no knowledge of the script. `test-app.mjs` is the one written with the
TypeScript client.

It connects to the address above and reconnects by itself after a refused upgrade and after any close. **Its
first connection sends the credential `wrong-credential`; every later one sends `test-credential`.**

It registers this `hello` (schemas are optional and are not compared; descriptions must not be empty):

```json
{
  "app": { "id": "aide_test_app", "name": "AIDE test app", "kind": "test" },
  "coworld": { "id": "cow_test", "league": "league_test" },
  "guide": "A test app. Its sensors and actuators exist to exercise an AIDE 2 client.",
  "sensors": [
    { "name": "counter", "description": "…", "subscribe": { "reports": "state", "min_interval_ms": 100 } },
    { "name": "clicks", "description": "…", "subscribe": { "reports": "events", "min_interval_ms": 100 } },
    { "name": "document", "description": "…", "pull": {} },
    { "name": "board", "description": "…", "subscribe": { "reports": "state", "min_interval_ms": 100 }, "pull": {} },
    { "name": "chat_seen", "description": "…", "pull": {} }
  ],
  "actuators": [
    { "name": "echo", "description": "…" }, { "name": "refuse", "description": "…" },
    { "name": "set_counter", "description": "…" }, { "name": "click", "description": "…" },
    { "name": "say", "description": "…" }, { "name": "cancel", "description": "…" }
  ]
}
```

Sensors:

| Sensor | Behaviour |
| --- | --- |
| `counter` | State. Its reading is `{ "count": <n> }`, 0 at the start, set by `set_counter`. |
| `clicks` | Events. Each is `{ "n": <k> }`, where k counts every click since the app started, from 1. The app holds at most 8 events between two pushes and lets the oldest go. |
| `document` | Pull only. Arguments `{ "from": a, "to": b }`; the value is `{ "lines": ["line a", …, "line b"] }`. `invalid` unless a and b are whole numbers with 1 ≤ a ≤ b. It builds the lines whatever their number, so that a large range makes an answer over the frame limit. |
| `board` | Both. Pushed, its reading is always `{ "size": 3 }`. Pulled with `{ "row": r }`, r from 1 to 3, the value is `{ "row": r, "cells": [r, 2r, 3r] }`; `invalid` for any other argument. |
| `chat_seen` | Pull only, no arguments. The value is the chat as the app has it: `{ "messages": [{ "seq", "role", "text", "asks"? }, …], "busy": <bool>, "activity": <string or null> }`, with `asks: true` on a message that asks. The script compares `seq`, `role`, `text` and `asks` with its own thread. |

Actuators:

| Actuator | Behaviour |
| --- | --- |
| `echo` | Its result is its arguments: `{ "result": <args> }`. |
| `refuse` | Arguments `{ "kind": k }`. Refuses with the error kind k (`invalid`, `failed`, `forbidden`, `busy` or `not_found`) and any message; for `busy` the error's `data` also has `"retry_after_ms": 500`. |
| `set_counter` | Arguments `{ "count": n }`. Sets the counter's reading and tells the client it may have changed. Answers `{}`. |
| `click` | Arguments `{ "times": t }`. Adds t events to `clicks`. Answers `{}`. |
| `say` | Arguments `{ "text", "context"? }`. Sends that chat message as the person. Answers `{}` at once, without waiting for the message to be delivered. |
| `cancel` | Sends `chat.cancel`. Answers `{}` at once. |

And one behaviour of its own: when a cogent message with `asks: true` joins its chat, it sends the chat message
`answer: <that message's text>`.

## The default script

The steps, in order, by their names in the report. "The cogent" and "the relay" are the peer.

| Step | What happens, and what must be true |
| --- | --- |
| `auth_refused` | The app's first connection carries `wrong-credential`. The relay closes it with 1008 and sends no binding, and the app connects again. The step looks at the code the relay sent, not at whether the app's transport echoed the Close frame. |
| `handshake_refused` | The second upgrade is refused with HTTP 503. The app connects a third time and is bound. |
| `binding` | The bound connection carried `test-credential`. |
| `hello_starting` | No cogent is connected. The app's `hello`, its first frame after the binding, is refused as `starting` with `retry_after_ms: 2000`. 250 ms later presence turns true, and the app must send `hello` again within 1500 ms of that: it does not wait out the 2000. `detail.sameId` says whether it kept the id. |
| `hello` | That `hello` carries the registration above. |
| `history_after_hello` | The app sends `chat.history` after the `hello`. |
| `chat_send_lost_answer` | `act say {"text":"Hello"}` is answered `{}`. The app's `chat.send` is taken by the cogent and the socket closes with 1012 in place of the answer. The app connects again and sends the same `chat.send` frame, with the same `id`; the cogent answers with the first receipt and has one message, not two. |
| `history_catch_up` | While the app was away the cogent said "Hello back.", which is pushed to nobody. On the new connection the app sends `hello`, then `chat.history`, and `chat_seen` comes to equal the thread. |
| `chat_message` | The cogent says "One more.", pushed. `chat_seen` comes to equal the thread. |
| `history_after_gap` | The cogent adds a message without pushing it, then pushes the next. The app, seeing a `seq` skipped, sends `chat.history` with an `after_seq` below the missing one, and `chat_seen` comes to equal the thread. |
| `asks` | The cogent says "Which colour?" with `asks: true`. The app sends `chat.send` with `answer: Which colour?`, and `chat_seen` comes to equal the thread, the question marked `asks`. |
| `chat_state` | The cogent sends `chat.state` with `busy: true`, `activity: "Thinking"`. `chat_seen` comes to show both. |
| `chat_cancel` | `act cancel` is answered `{}`, the app sends `chat.cancel`, the cogent answers and sends `chat.state` with `busy: false`, and `chat_seen` comes to show it. |
| `relay_unavailable` | `act say {"text":"Again"}`. The relay refuses the app's `chat.send` with `unavailable`. The app sends the same frame again, with the same `id`, within 20 seconds, and `chat_seen` comes to equal the thread. |
| `subscribe_below_minimum` | `subscribe counter` at 10 ms is answered `{ "interval_ms": 100 }`, and the first push follows at once: `{ "sensor": "counter", "seq": 1, "value": { "count": 0 } }`. |
| `subscribe_not_found` | `subscribe` to `nope`, and to `document`, which has no subscribe part, are both answered `not_found`. |
| `state_dedupe` | `set_counter` to 0, the reading it has: no push for 350 ms. Then to 1, 2 and 3 at once: pushes follow until one carries 3, each with the next `seq`, none equal to the one before it, none sooner than the interval after the one before it. Then to 3 again: no push for 350 ms. |
| `event_batching` | `subscribe clicks` at 300 ms is answered `{ "interval_ms": 300 }`; no push for 200 ms, there being no events. `click` once: the first push is `{ "sensor": "clicks", "seq": 1, "events": [{ "n": 1 }], "dropped": 0 }`. `click` five times at once: the events 2 to 6 arrive in order, nothing dropped, the pushes an interval apart, and at least one push holds several events. |
| `event_overflow` | `click` twenty times right after a push. The pushes that follow hold at most 8 events each, in order, up to the newest; each one's `dropped` is exactly the number of events missing before its first; and some were dropped. |
| `unsubscribe` | `unsubscribe clicks` is answered `{}`. A click after it is not pushed for 500 ms. |
| `sensor_with_both` | `subscribe board` pushes `{ "size": 3 }` with `seq` 1; `pull board {"row":2}` is answered `{ "value": { "row": 2, "cells": [2, 4, 6] } }`. |
| `presence_returns` | Presence turns false, and 200 ms later true. The app sends `hello` within 1500 ms and `chat.history` after it. Its subscriptions are gone: `set_counter` to 7 pushes nothing for 400 ms. `subscribe counter` again pushes `{ "count": 7 }` with `seq` 1. |
| `cogent_replaced` | The relay announces `present: true` again, with no `false` before it: another cogent connection took the workspace over. The app sends `hello` within 1500 ms and `chat.history` after it. The subscription to `counter` is gone: `set_counter` to 8 pushes nothing for 400 ms. |
| `pull_with_arguments` | `pull document {"from":2,"to":4}` is answered `{ "value": { "lines": ["line 2", "line 3", "line 4"] } }`; with `from: "x"`, `invalid`; `pull nope`, and `pull counter`, which has no pull part, `not_found`. |
| `act_success` | `act echo` with nested arguments is answered `{ "result": <the same> }`. |
| `act_errors` | `act refuse` with each of the five kinds is answered with `{ "code": -32000, "message": <non-empty>, "data": { "code": <kind> } }`, `busy` with `retry_after_ms: 500`. `act nope` is answered `not_found`. |
| `act_repeated_id` | With `clicks` subscribed again, `act click {"times":1}` is sent twice under one `id`. Both answers are the same and one event is pushed, not two. |
| `unsupported` | A request with the method `frobnicate` is answered `unsupported`. A frame with the method `frobnicated`, sent as a notification, is answered `unsupported` too, since the method is all the app has to go by, and `act echo` still works. |
| `too_large` | `pull document {"from":1,"to":100000}`, whose answer is over 1048576 bytes, is answered `too_large`. `act echo` still works. |

The pushes of one subscription are checked throughout: `seq` counts from 1 with none missing, and two pushes are
never closer than 0.6 of the interval, measured where they arrive.
