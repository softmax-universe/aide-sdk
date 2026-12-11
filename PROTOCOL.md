# AIDE 2

AIDE 2 is the protocol between an **app** and a **cogent**. The app is a program a person uses (a game client, a
music editor, a web page) that has this SDK built in. The cogent is that person's agent, running in their Softmax
workspace. A **relay** sits between them and carries frames; it reads no more of one than its `id`.

This file is the whole protocol. There is no other contract, schema file or generated type. It replaces the AIDE
1.0.0 contract (`asyncapi.json`), which had about forty operations.

The protocol has four verbs:

| Verb | Direction | What it is |
| --- | --- | --- |
| **chat** | both ways | The person and their cogent talk. The SDK handles all of it; the app may listen in to draw it. |
| **act** | cogent to app | The cogent uses one of the app's actuators. |
| **subscribe** | cogent to app | The cogent asks the app to push one of its sensors, no more often than an interval. |
| **pull** | cogent to app | The cogent asks for one reading of a sensor, now, with arguments. For costly data. |

The app says what its sensors and actuators are in a **registration**, sent when it connects. What a sensor reports
and what an actuator takes are the app's to define: this protocol carries them and gives them no meaning, in the way
HTTP carries a PUT or a GET.

## Transport

- A WebSocket with the subprotocol `aide.2`. The app connects to
  `wss://<api host>/v2/workspaces/<workspace id>/aide/2/frontend`; the cogent connects to `.../aide/2/backend`.
- Every frame is a text frame holding one JSON object.
- There is one way to prove who you are, and it is the same for the app and the cogent: the first frame a side
  sends is `{"auth":{"token":"<credential>"}}`. Nothing else carries a credential: no header on the upgrade, no
  cookie, nothing in the URL. So any WebSocket client will do, a browser's included. The relay closes the socket
  with code 1008 if the first frame is anything else, if the credential is not good for this workspace, or if no
  frame comes within 10 seconds.
- The relay's first frame to each side, sent once it has accepted the credential, is the binding:
  `{"binding":{"frontend_id":"<uuid>","version":"2","max_message_bytes":1048576}}` (the cogent gets `backend_id`
  in place of `frontend_id`). A side must not send a frame larger than `max_message_bytes`, and sends nothing
  between its credential and the binding.

### What the relay does

The relay carries any JSON object from an app to the cogent and back. It reads nothing in a frame except its size
and its `id`, and it treats every frame alike: it does not know which methods exist, or which frames are requests.
It closes a socket that sends a binary frame (code 1003) or a frame over the limit (1009), and drops a text frame
that is not one JSON object. It refuses an upgrade that does not ask for exactly `aide.2`.
It originates four frames and no others:

- The binding, above.
- `{"jsonrpc":"2.0","id":"<uuid>","method":"aide.presence","params":{"present":true|false}}` to each app, when it binds and
  whenever the cogent arrives or leaves. A cogent connection that replaces another arrives, so `present: true` can
  follow `present: true`.
- To the cogent, when an app's socket closes: the frame for `frontend.closed` (below).
- A refusal, when an app sends a frame while no cogent is connected, under that frame's `id`, whatever the frame is:
  `{"jsonrpc":"2.0","id":<id>,"error":{"code":-32000,"message":"...","data":{"code":"starting","retry_after_ms":2000}}}`.
  The `data.code` is `starting` (the workspace is being woken; send the same frame again, with the same id, after
  `retry_after_ms` or when presence turns true), `paused` (its owner paused it), `gone` (it no longer exists),
  `forbidden` (this person may not use it) or `unavailable` (the relay could not find out; try again).
  Any frame from an app wakes a sleeping workspace. An app ignores a refusal of a frame it expects no answer to.

The relay keeps no record of requests in flight: it does not time them out, count them, or answer for a side that
left. Each side sets its own time limit on a request it made.

Frames to and from the cogent are wrapped, because one cogent serves many apps:
`{"frontend_id":"<uuid>","message":{...}}`. The relay adds a `trace_context` object to the wrapper it sends, which
the cogent may send back on its answer or leave out. A wrapped frame may be up to 256 bytes larger than
`max_message_bytes`, so the cogent's socket must accept that much. The relay tells the cogent an app left with
`{"frontend_id":"<uuid>","message":{"jsonrpc":"2.0","id":"<uuid>","method":"frontend.closed"}}`. If a second cogent binds, it
replaces the first, whose socket is closed.

## Envelope

Frames between app and cogent are JSON-RPC 2.0:

- A request or a notification: `{"jsonrpc":"2.0","id":"<uuid>","method":"...","params":{...}}`.
- An answer to a request: `{"jsonrpc":"2.0","id":"<the request's>","result":{...}}` or
  `{"jsonrpc":"2.0","id":"<the request's>","error":{...}}`.

Every frame has an `id`, which its sender makes: a UUID, new for each request and each notification. It ties an
answer to its request and marks a frame sent again as the same frame. It never says what kind of frame this is.
The `method` alone does: a request gets an answer and a notification gets none, and which methods are which is
fixed here.

| Notification | From |
| --- | --- |
| `sense` | app |
| `chat.message`, `chat.state` | cogent |
| `aide.presence`, `frontend.closed` | relay |

Every other method is a request.

An error is `{"code":-32000,"message":"<for a person or a model to read>","data":{"code":"<kind>"}}`. The kinds:

| Kind | Meaning |
| --- | --- |
| `not_found` | No such sensor, actuator or thread. |
| `invalid` | The arguments are not what the sensor or actuator takes. The message says what is wrong. |
| `failed` | It was tried and did not work. The message says why. |
| `forbidden` | The person or the app does not allow it. |
| `busy` | Not now. `data.retry_after_ms` may say when. |
| `too_large` | The answer would not fit in one frame. |
| `unsupported` | The receiver does not know the method. |
| `inference_unavailable` | The cogent cannot think now. `data.reason` is `budget_exhausted`, `rate_limited` or `provider_unavailable`; `data.until` may give a time. |
| `starting`, `paused`, `gone`, `unavailable` | From the relay only, as above. |

A side that receives a method it does not know takes it for a request and answers `unsupported`; the sender of a
notification ignores an answer to it. A side ignores members of `params` or `result` it does not know. This is how the protocol grows.

A request may be sent again with the same `id` when its outcome is unknown (the socket closed, or no answer came).
The receiver must treat a repeated `id` as the same request: `chat.send` and `hello` are safe to repeat; an app must
not run an `act` twice for one `id` it has already answered on this connection.

## Registration: `hello`

App to cogent, a request. The app sends it as its first frame after the binding (which wakes a sleeping
workspace), again each time the relay announces `present: true` after that (the cogent's connection is a new one,
which has not heard from this app), and again whenever its sensors or actuators change while the cogent is
present. Each `hello` replaces the one before it on this connection.

```json
{
  "app": { "id": "lmms", "name": "LMMS", "version": "1.3.0", "kind": "native" },
  "coworld": { "id": "cow_...", "league": "league_..." },
  "guide": "Prose for the cogent: what this app is, what the person does in it, how to use what is below.",
  "sensors": [
    {
      "name": "transport",
      "description": "Whether the song is playing, and where the play head is.",
      "subscribe": { "reports": "state", "min_interval_ms": 250 },
      "value": { "type": "object", "properties": { "playing": { "type": "boolean" }, "bar": { "type": "number" } } }
    },
    {
      "name": "user_action",
      "description": "Each change the person makes to the project.",
      "subscribe": { "reports": "events", "min_interval_ms": 250 }
    },
    {
      "name": "audio",
      "description": "A rendering of some bars of one mixer channel.",
      "pull": { "args": { "type": "object", "properties": { "bars": { "type": "array" } }, "required": ["bars"] } }
    }
  ],
  "actuators": [
    {
      "name": "set_control",
      "description": "Set one knob or slider.",
      "args": { "type": "object", "properties": { "control": { "type": "string" }, "value": { "type": "number", "minimum": 0, "maximum": 1, "multipleOf": 0.01 } }, "required": ["control", "value"] }
    }
  ]
}
```

- `app.id` is required and names the program, the same on every run. The rest of `app` is optional.
- `coworld` is optional: the Softmax coworld that this app is a client of, and optionally the league in it. An app
  that is no coworld leaves it out.
- `guide` is optional prose, at most 32 KiB.
- A sensor has a `name` (unique among the app's sensors), a `description`, and at least one of `subscribe` and
  `pull`. `value` is an optional JSON Schema of what it reports.
  - `subscribe.reports` is `state` (only the newest reading matters) or `events` (each one matters, none may be
    skipped). `subscribe.min_interval_ms` is the fastest the app will push it.
  - `pull.args` is an optional JSON Schema of the arguments a pull takes. One sensor may offer both, as when a
    cheap outline is pushed and the detail is pulled.
- An actuator has a `name` (unique among the app's actuators), a `description`, and optional JSON Schemas `args`
  and `result`. A schema should give ranges and steps (`minimum`, `maximum`, `multipleOf`, `enum`) where they
  exist, so that a small model can choose a value.
- Names match `^[a-z][a-z0-9_]{0,63}$`. `sensors` and `actuators` may be empty; an app with neither still chats.
- A registration has at most 256 sensors and actuators together, and is at most 256 KiB as JSON; one over either
  is refused `too_large`. `app.id`, `name`, `version` and `kind` are at most 128 characters each.

The schemas are JSON Schema 2020-12 and are advice to the cogent. The cogent should check its own `act` and `pull`
arguments against them before sending, to fail fast; the app remains the judge and answers `invalid` for what it
does not take.

Result:

```json
{
  "chat": { "thread": "<id>", "last_seq": 41, "busy": false },
  "episode": {
    "appId": "lmms",
    "traceId": "trc_...",
    "otelTraceId": "0123456789abcdef0123456789abcdef"
  }
}
```

`chat.thread` is the conversation this connection is in, `last_seq` the sequence number of its newest message (0
when it has none), and `busy` whether the cogent is working on a message in it.

`episode` is optional, and may be left out when the cogent does not bind the connection to an episode. `appId` and
`traceId` are non-empty identifier strings containing no Unicode `White_Space` or `Cc` control characters (leading,
trailing, or internal); `otelTraceId` is an optional 32-character lowercase hex W3C Trace ID that must be nonzero (not
`00000000000000000000000000000000`), and `null` is treated identically to absence. `episode` is additive: `0.6.0` peers
ignore it, and clients ignore a missing or malformed `episode` without failing `hello`.

After every `hello` the cogent sends `subscribe` again for each sensor it wants. The app drops all subscriptions
when it sends a `hello` because the relay announced the cogent, and keeps them, for the sensors still registered, when it sends
a `hello` only because its registration changed.

## chat

The SDK does all of this for the app. An app calls "send this text" and is told of each message; it need not know
the methods.

A **thread** is one conversation. Each connection is in one thread, which the cogent chooses at `hello` (by the
person, the app and the coworld) and names in the result. Every chat method takes an optional `thread`; without it
the connection's own thread is meant. A message is:

```json
{ "seq": 42, "role": "user", "text": "Add a drum track", "at": "2026-12-04T19:02:11Z" }
```

`seq` counts up from 1 within the thread. `role` is `user` or `cogent`. A cogent message may carry `"asks": true`:
it is a question, and the cogent waits for the answer.

| Method | From | Kind | Params | Result |
| --- | --- | --- | --- | --- |
| `chat.send` | app | request | `{ text, context?, thread? }` | `{ thread, seq }` |
| `chat.history` | app | request | `{ after_seq?, limit?, thread? }` | `{ thread, messages, more, busy }` |
| `chat.cancel` | app | request | `{ thread? }` | `{ cancelled }` |
| `chat.message` | cogent | notification | `{ thread, message }` | |
| `chat.state` | cogent | notification | `{ thread, busy, activity?, error? }` | |

- `chat.send`: the person's message, at most 64 KiB of text (a cogent's message has the same limit; a longer one
  is refused `invalid`). `context` is an optional JSON object saying what the person has in front of them at that
  moment; its keys are the app's. The result means the cogent has the message, not that it has answered. If the
  newest cogent message in the thread has `asks: true`, this message is the answer to it; there is no other way to
  answer. An `inference_unavailable` error means the message was not taken.
- `chat.history`: messages with `seq` greater than `after_seq` (default 0), oldest first, at most `limit` (default
  and maximum 200). `more` says whether later ones remain. The SDK calls it after each `hello`, because messages
  pushed while it was away are not sent again. To show only the newest, it asks after `last_seq` less a count.
- `chat.cancel`: stop the work on the thread's newest message.
- `chat.message`: every message added to the thread, the person's own included, so that two apps open on one
  thread show the same thing. When a `seq` is skipped the SDK reads the history.
- `chat.state`: `busy` is whether the cogent is working. `activity` is a short phrase for what it is doing (for a
  status line). `error` is `{ code, message, until? }` when the work on a message ended in failure.

## act

Cogent to app, a request.

```json
{ "actuator": "set_control", "args": { "control": "master.volume", "value": 0.8 } }
```

Result: `{ "result": <any JSON value> }`; `{}` when the actuator has nothing to say. Errors: `not_found`,
`invalid`, `failed`, `forbidden`, `busy`, and `too_large` when the result does not fit in a frame (the actuator
has run all the same).

A way to do several things in one request is the app's to offer, as an actuator that takes a list.

## subscribe

Cogent to app, a request. One subscription per sensor per connection: a second `subscribe` for the same sensor
replaces the first.

```json
{ "sensor": "transport", "interval_ms": 500 }
```

Result: `{ "interval_ms": 500 }`, the interval the app will keep, which is the larger of what was asked and the
sensor's `min_interval_ms`. Without `interval_ms` the minimum is meant. Errors: `not_found` (no such sensor, or it
has no `subscribe`), `invalid` (the interval is not a number of milliseconds).

`unsubscribe` takes `{ "sensor": "transport" }` and answers `{}`.

The app then pushes readings as `sense` notifications, at most one per interval for that sensor:

```json
{ "sensor": "transport", "seq": 7, "value": { "playing": true, "bar": 12.5 } }
{ "sensor": "user_action", "seq": 3, "events": [ { "change": "note_added" } ], "dropped": 0 }
```

- A `state` sensor is pushed once at once when subscribed, and after that only when its reading has changed since
  the last push. `value` is the whole reading.
- An `events` sensor is pushed only when there are events: `events` holds, in order, all that happened since the
  last push. The app may bound what it holds between pushes; `dropped` counts the oldest ones it let go.
- `seq` counts up from 1 for each sensor on each subscription, so the cogent can tell a missed push.

A subscription ends with `unsubscribe`, when a `hello` no longer registers the sensor, when the relay
sends `aide.presence`, or when the connection closes.

The cogent keeps one subscription per sensor per connection, at the shortest interval any of its parts wants, and
hands the readings to those parts itself. That routing is inside the cogent and is not part of this protocol.

## pull

Cogent to app, a request.

```json
{ "sensor": "audio", "args": { "bars": [1, 4], "format": "ogg" } }
```

Result: `{ "value": <any JSON value> }`. Errors: `not_found` (no such sensor, or it has no `pull`), `invalid`,
`failed`, `busy`, `too_large`.

A pull changes nothing in the app. The app may take as long as the reading needs before it answers; the cogent
decides how long it waits.

## What is not here

These were operations of AIDE 1.0.0. Each is now built from the four verbs or left to one side.

| 1.0.0 | Now |
| --- | --- |
| `surface.event` with a client guide | `hello.guide` |
| `surface.event` with a component catalog; `surface.act` to show a view | An actuator the app registers, such as `display_view`, whose `args` schema is the view's |
| `surface.event` with a sensor reading | `sense`, after a `subscribe` |
| `surface.act`, `surface.pull` | `act`, `pull` |
| `policy.create`, `policy.update`, `policy.list` | An actuator such as `submit_policy` and a pulled sensor such as `policies`, where an app takes policies |
| `clarification.request`, `clarification.response` | A cogent message with `asks: true`; the person's next message |
| `session.open`, `session.page`, session scope and source | The thread the cogent gives at `hello` |
| `chat.events`, `chat.finished`, `state.get` of a request | `chat.state` |
| `state.list` of tasks and goals, `state.changed` | Not carried. An app that shows the cogent's work registers an actuator for it. |
| `input.respond`, `task.cancel`, `browser.*`, `voice.profile.*` | Removed |
