## The app end of AIDE 2 for a program with a frame loop. PROTOCOL.md at the
## root of this repository is the whole protocol: four verbs (chat, act,
## subscribe, pull) and a registration of the app's sensors and actuators.
##
## The host polls Windy once per frame for WebSocket and HTTP I/O, then calls
## each link's `processPending` and takes the resulting events with `take`.
## Incoming messages, app actuators, subscriptions and retries are processed
## on the host's thread.
##
## The socket offers the `aide.2` subprotocol and sends the credential in its
## first frame.

import std/[algorithm, json, monotimes, options, sequtils, strutils, sysrand,
  tables, times, unicode]
import windy
import workspaces

const
  AideProtocol* = "2"
    ## The protocol this client speaks. A program that needs it can check it
    ## when it is compiled.
  Subprotocol = "aide." & AideProtocol
  # This side's own limit on a request it made. The outcome is unknown after.
  RequestTimeout = 30.0
  OpeningTimeout = 30.0
  FirstRetry = 1.0
  LastRetry = 30.0
  # A message whose answer was lost is sent this many times in all.
  DeliveryAttempts = 6
  # A starting workspace is asked again at most this often and this long.
  StartingAttempts = 60
  StartingDeadline = 600.0
  StartingRetry = 2.0
  # How many answered `act` ids a connection remembers, so that a repeated
  # id is never run twice.
  RememberedActs = 256
  GuideLimit = 32 * 1024
  # The kinds an app's proc may refuse with. Anything else is `failed`.
  RefusalKinds = ["not_found", "invalid", "failed", "forbidden", "busy",
    "too_large"]

type
  AideError* = object of CatchableError
    ## What an actuator's or a sensor's proc raises to refuse a request. Its
    ## `msg` is for the cogent to read.
    kind*: string ## `invalid`, `failed`, `forbidden`, `busy`, `not_found`
                  ## or `too_large`.
    data*: JsonNode ## More for the error's data, such as `retry_after_ms`.
  AideFailure* = object
    ## Why something did not work. `kind` is "" when nothing is wrong.
    kind*: string ## A kind from PROTOCOL.md, or one of this client's:
                  ## `transport_unavailable` (no answer came, so the outcome
                  ## is unknown) and `unauthorized`.
    message*: string
    data*: JsonNode ## The error's data, such as `until` or `reason`, or nil.
  AideApp* = object
    ## The program. `id` is the same on every run; the rest is optional.
    id*, name*, version*, kind*: string
  AideCoworld* = object
    ## The Softmax coworld this app is a client of, and the league in it.
    id*, league*: string
  AideCredential* = proc(): string
    ## Asked before every connection. "" when there is none.
  AideRun* = proc(args: JsonNode): JsonNode
    ## An actuator, or a sensor's pull. `args` is what the cogent sent, an
    ## empty object when it sent none: the proc is the judge of it. Raise an
    ## `AideError` to refuse; anything else raised is answered as `failed`.
  AideRead* = proc(): JsonNode
    ## A state sensor's whole reading, now.
  Reports = enum
    ReportsState = "state"
    ReportsEvents = "events"
  AideSubscribe* = ref object
    ## A sensor's subscribe part. Make one with `aideState` or `aideEvents`.
    reports: Reports
    minIntervalMs, buffer: int
    read: AideRead
  AidePull* = ref object
    ## A sensor's pull part. Make one with `aidePull`.
    args: JsonNode
    read: AideRun
  AideSensor* = ref object
    ## Something the cogent can watch, ask for, or both.
    link: AideLink
    name, description: string
    value: JsonNode
    subscribe: AideSubscribe
    pull: AidePull
  AideActuator* = ref object
    ## Something the cogent can do in the app.
    link: AideLink
    name, description: string
    args, result: JsonNode
    run: AideRun
  AideSocket* = enum
    AideConnecting ## No socket is bound: one is on its way.
    AideBound      ## The relay has bound a socket.
    AideClosed     ## `close` was called.
  AideEpisode* = object
    ## The episode the cogent attached to this connection in its `hello`
    ## answer.
    appId*, traceId*: string
    otelTraceId*: Option[string]
  AideConnection* = object
    ## What a host can show of the link.
    socket*: AideSocket
    present*: bool ## The cogent is connected to the relay.
    ready*: bool   ## The cogent has answered this connection's `hello`: it
                   ## knows the app, and chat works.
    workspace*: string ## `starting`, `paused` or `gone`: what the relay last
                       ## said when it refused a request for want of a
                       ## cogent. "" once the cogent is back.
    error*: AideFailure ## Why the link is not ready, when it is none of
                        ## those: no credential, a refused one, a refused
                        ## `hello`.
    episode*: Option[AideEpisode] ## The episode the cogent attached to this
                                  ## connection in its `hello` answer, if any.
  AideMessage* = object
    ## One message of the thread.
    seq*: int
    role*: string ## `user` or `cogent`.
    text*, at*: string
    asks*: bool ## A question from the cogent: the person's next message is
                ## the answer.
  AideChat* = object
    thread*: string ## The conversation this link is in, once the cogent has
                    ## said.
    busy*: bool ## The cogent is working on a message.
    activity*: string ## A short phrase for what it is doing, or "".
    error*: AideFailure ## How the work on a message ended, when it failed.
  AidePending* = object
    ## A message sent here that the cogent has not taken yet.
    id*, text*, at*: string
    context*: JsonNode
  AideEventKind* = enum
    AideConnectionChanged ## `connection` or `status` changed.
    AideMessageAdded      ## `message` joined `messages`, the person's own
                          ## included.
    AideChatChanged       ## `chat` changed: busy, activity or error.
    AideSendFailed        ## The cogent did not take `pending`, because of
                          ## `error`. It is no longer in `pending`.
    AideFault             ## An app's proc failed where no answer could carry
                          ## it, or something was too large to push: `error`.
  AideEvent* = object
    kind*: AideEventKind
    message*: AideMessage
    pending*: AidePending
    error*: AideFailure
  Presence = enum
    PresenceUnknown, CogentAway, CogentHere
  CallKind = enum
    CallHello, CallHistory, CallSend, CallCancel
  Call = object
    kind: CallKind
    deadline: float
  Hello = object
    ## The newest `hello` of this connection.
    id, text: string
    answered: bool
    attempt, starting: int
    startedAt, retryAt: float
  Outgoing = object
    ## A chat message on its way: the same frame on every delivery.
    pending: AidePending
    frame: string
    inFlight, waitsForCogent: bool
    attempt, starting: int
    startedAt, retryAt: float
  Subscription = ref object
    ## One sensor's subscription on one connection.
    sensor: AideSensor
    interval: float
    seq: int ## Of the last push; the first is 1.
    pushedAt, readAt: float
    # State: the JSON text last pushed, and whether it may have changed.
    last: string ## Empty until the first push; every JSON encoding is nonempty.
    due: bool
    # Events: the JSON text of each one not pushed yet, and how many older
    # ones were let go.
    events: seq[string]
    dropped: int
  AideLink* = ref object
    app: AideApp
    coworld: AideCoworld
    guide, server, workspaceId: string
    credential: AideCredential
    recent: int
    token, refused: string
    foundWorkspace: bool
    socket: WebSocketHandle
    request: HttpRequestHandle
    connected, requesting, opening, closed: bool
    attempt, maxMessageBytes: int
    retryAt, delay, openingAt: float
    note: string
    inbox: seq[string]
    ended: Option[string]
    state: AideConnection
    shown: (AideConnection, string)
    presence: Presence
    sensors: OrderedTable[string, AideSensor]
    actuators: OrderedTable[string, AideActuator]
    registrationChanged: bool
    hello: Hello
    calls: Table[string, Call]
    subscriptions: Table[string, Subscription]
    pendingSensors: seq[Subscription]
    readingJson, senseFrame: string
    acts: OrderedTable[string, string]
    talk: AideChat
    said: seq[AideMessage]
    lastSeq: int
    ahead: Table[int, AideMessage]
    reading, readAgain: bool
    outbox: seq[Outgoing]
    events: seq[AideEvent]

proc clock(): float =
  float(getMonoTime().ticks) / 1_000_000_000

proc newId(): string =
  ## A random UUID.
  var bytes = urandom(16)
  bytes[6] = (bytes[6] and 0x0F) or 0x40
  bytes[8] = (bytes[8] and 0x3F) or 0x80
  for index, byte in bytes:
    if index in [4, 6, 8, 10]:
      result.add '-'
    result.add toHex(int(byte), 2).toLowerAscii()

proc newAideError*(kind, message: string, data: JsonNode = nil): ref AideError =
  ## What an app's proc raises to refuse: `raise newAideError("invalid",
  ## "value is between 0 and 1.")`.
  result = newException(AideError, message)
  result.kind = kind
  result.data = data

proc failure(kind, message: string, data: JsonNode = nil): AideFailure =
  AideFailure(kind: kind, message: message, data: data)

proc failureOf(error: JsonNode): AideFailure =
  ## The error member of an answer.
  let data = error{"data"}
  result = failure("failed",
    error{"message"}.getStr("The request was refused."), data)
  if data{"code"}.getStr.len > 0:
    result.kind = data{"code"}.getStr
  elif error{"code"}.getInt == -32601:
    result.kind = "unsupported"

proc retryable(kind: string): bool =
  ## The relay could not carry the request, or no answer came: the same
  ## request, under its id, may be tried again.
  kind in ["transport_unavailable", "unavailable"]

proc errorFrame(id: JsonNode, kind, message: string,
    data: JsonNode = nil): string =
  let body = if data != nil and data.kind == JObject: data.copy
    else: newJObject()
  body["code"] = %kind
  $(%*{"jsonrpc": "2.0", "id": id, "error": {"code": -32000,
    "message": message, "data": body}})

proc resultFrame(id, answer: JsonNode): string =
  $(%*{"jsonrpc": "2.0", "id": id, "result": answer})

proc status*(link: AideLink): string =
  ## Where the link is, in words for the person.
  let state = link.state
  if state.socket != AideBound:
    link.note
  elif state.ready:
    "Connected to your cogent."
  elif state.workspace == "paused":
    "Your cogent is paused. Resume it at softmax.com."
  elif state.workspace == "gone":
    "Your cogent's workspace no longer exists."
  elif state.error.kind.len > 0:
    "Your cogent refused this app: " & state.error.message
  elif state.workspace == "starting" or link.presence == CogentAway:
    "Waking your cogent..."
  else:
    "Connecting to your cogent..."

proc connection*(link: AideLink): AideConnection =
  link.state

proc chat*(link: AideLink): AideChat =
  ## The thread, and whether the cogent is working.
  link.talk

proc messages*(link: AideLink): lent seq[AideMessage] =
  ## The messages this link has read, in order.
  link.said

proc pending*(link: AideLink): seq[AidePending] =
  ## Messages sent here that the cogent has not taken, oldest first.
  for outgoing in link.outbox:
    result.add outgoing.pending

proc take*(link: AideLink): seq[AideEvent] =
  ## Everything that happened since the last call, oldest first.
  result = move link.events
  link.events = @[]

proc fault(link: AideLink, kind, message: string) =
  link.events.add AideEvent(kind: AideFault, error: failure(kind, message))

proc fits(link: AideLink, frame: string): bool =
  ## Whether the relay carries a frame of this text.
  frame.len <= link.maxMessageBytes

proc transmit(link: AideLink, frame: string) =
  if link.connected:
    link.socket.send(frame)

proc ask(link: AideLink, kind: CallKind, id, name, params: string) =
  ## One delivery of a request of ours. The same id again shares the answer.
  link.calls[id] = Call(kind: kind, deadline: clock() + RequestTimeout)
  link.transmit("{\"jsonrpc\":\"2.0\",\"id\":" & escapeJson(id) &
    ",\"method\":" & escapeJson(name) & ",\"params\":" & params & "}")

proc isValidEpisodeId(id: string): bool =
  if id.len == 0:
    return false
  for ch in id:
    if ord(ch) <= 0x20 or ord(ch) == 0x7f:
      return false
  for r in id.runes:
    let code = uint32(r)
    if (code >= 0x80'u32 and code <= 0x9f'u32) or r.isWhiteSpace:
      return false
  true

proc isValidOtelTraceId(id: string): bool =
  if id.len != 32:
    return false
  var nonZero = false
  for ch in id:
    if ch notin {'0' .. '9', 'a' .. 'f'}:
      return false
    if ch != '0':
      nonZero = true
  nonZero

proc parseEpisode(node: JsonNode): Option[AideEpisode] =
  if node == nil or node.kind != JObject:
    return none(AideEpisode)
  let
    appIdNode = node{"appId"}
    traceIdNode = node{"traceId"}
  if appIdNode == nil or appIdNode.kind != JString or
      traceIdNode == nil or traceIdNode.kind != JString:
    return none(AideEpisode)
  let
    appId = appIdNode.getStr
    traceId = traceIdNode.getStr
  if not isValidEpisodeId(appId) or not isValidEpisodeId(traceId):
    return none(AideEpisode)
  var otelTraceId = none(string)
  let otelNode = node{"otelTraceId"}
  if otelNode != nil and otelNode.kind != JNull:
    if otelNode.kind != JString or not isValidOtelTraceId(otelNode.getStr):
      return none(AideEpisode)
    otelTraceId = some(otelNode.getStr)
  some(AideEpisode(appId: appId, traceId: traceId, otelTraceId: otelTraceId))

proc noteRefusal(link: AideLink, kind: string) =
  if kind in ["starting", "paused", "gone"]:
    link.state.ready = false
    link.state.workspace = kind
    link.state.episode = none(AideEpisode)

# Registration

proc checkName(what, name: string) =
  if name.len notin 1 .. 64 or name[0] notin {'a' .. 'z'} or
      not name.allCharsInSet({'a' .. 'z', '0' .. '9', '_'}):
    raise newException(ValueError, what & " cannot be named " & escapeJson(name))

proc aideState*(minIntervalMs: int, read: AideRead): AideSubscribe =
  ## A subscribe part for a sensor of which only the newest reading matters.
  ## While the cogent is subscribed, `read` is called when it subscribes and
  ## after `changed`, at most once per interval, and a reading is pushed only
  ## when its JSON text differs from the last one pushed.
  AideSubscribe(reports: ReportsState, minIntervalMs: minIntervalMs,
    read: read)

proc aideEvents*(minIntervalMs: int, buffer = 256): AideSubscribe =
  ## A subscribe part for a sensor of which each event matters. Events added
  ## with `emit` travel together, in order, at most one push per interval.
  ## At most `buffer` are held between two pushes: the oldest are let go, and
  ## the cogent is told how many.
  AideSubscribe(reports: ReportsEvents, minIntervalMs: minIntervalMs,
    buffer: buffer)

proc aidePull*(read: AideRun, args: JsonNode = nil): AidePull =
  ## A pull part: one reading on request, with arguments, for what is too
  ## costly to push. `args` is the JSON Schema of the arguments.
  AidePull(read: read, args: args)

proc sensor*(link: AideLink, name, description: string,
    subscribe: AideSubscribe = nil, pull: AidePull = nil,
    value: JsonNode = nil): AideSensor =
  ## Adds a sensor to the registration, with a subscribe part, a pull part
  ## or both. `value` is the JSON Schema of what it reports. The schemas are
  ## advice to the cogent: nothing here checks against them.
  checkName("A sensor", name)
  if name in link.sensors:
    raise newException(ValueError, "There is already a sensor named " & name)
  if subscribe == nil and pull == nil:
    raise newException(ValueError,
      "The sensor " & name & " needs a subscribe part, a pull part or both")
  if subscribe != nil and (subscribe.minIntervalMs < 0 or
      (subscribe.reports == ReportsState and subscribe.read == nil) or
      (subscribe.reports == ReportsEvents and subscribe.buffer < 1)):
    raise newException(ValueError,
      "The sensor " & name & " has an unusable subscribe part")
  if pull != nil and pull.read == nil:
    raise newException(ValueError,
      "The sensor " & name & " has a pull part that reads nothing")
  result = AideSensor(link: link, name: name, description: description,
    value: value, subscribe: subscribe, pull: pull)
  link.sensors[name] = result
  link.registrationChanged = true

proc actuator*(link: AideLink, name, description: string, run: AideRun,
    args: JsonNode = nil, returns: JsonNode = nil): AideActuator =
  ## Adds an actuator to the registration. `run` does it and returns what
  ## there is to say, or nil. `args` and `returns` are the JSON Schemas of
  ## its arguments and its result: give ranges and steps where they exist,
  ## so that a small model can choose.
  checkName("An actuator", name)
  if name in link.actuators:
    raise newException(ValueError,
      "There is already an actuator named " & name)
  result = AideActuator(link: link, name: name, description: description,
    args: args, result: returns, run: run)
  link.actuators[name] = result
  link.registrationChanged = true

proc held(sensor: AideSensor): Subscription =
  ## The cogent's subscription to this sensor, or nil.
  result = sensor.link.subscriptions.getOrDefault(sensor.name)
  if result != nil and result.sensor != sensor:
    result = nil

proc changed*(sensor: AideSensor) =
  ## A state sensor's reading may have changed. Cheap, and safe to call on
  ## every frame: with no subscription nothing is read.
  if sensor.subscribe == nil or sensor.subscribe.reports != ReportsState:
    raise newException(ValueError,
      "The sensor " & sensor.name & " does not report state")
  let subscription = sensor.held
  if subscription != nil:
    subscription.due = true

proc emit*(sensor: AideSensor, event: JsonNode) =
  ## Adds an event to an events sensor. It is not kept when the cogent is
  ## not subscribed.
  if sensor.subscribe == nil or sensor.subscribe.reports != ReportsEvents:
    raise newException(ValueError,
      "The sensor " & sensor.name & " does not report events")
  let subscription = sensor.held
  if subscription == nil:
    return
  # Taken as it is now: the app may change the node afterwards.
  subscription.events.add $event
  if subscription.events.len > sensor.subscribe.buffer:
    subscription.events.delete(0)
    inc subscription.dropped

proc remove*(sensor: AideSensor) =
  ## Takes the sensor out of the registration, and ends its subscription.
  let link = sensor.link
  if link.sensors.getOrDefault(sensor.name) != sensor:
    return
  if sensor.held != nil:
    link.subscriptions.del(sensor.name)
  link.sensors.del(sensor.name)
  link.registrationChanged = true

proc remove*(actuator: AideActuator) =
  ## Takes the actuator out of the registration.
  let link = actuator.link
  if link.actuators.getOrDefault(actuator.name) == actuator:
    link.actuators.del(actuator.name)
    link.registrationChanged = true

proc registration(link: AideLink): string =
  ## The params of a `hello`.
  let app = %*{"id": link.app.id}
  for (key, value) in [("name", link.app.name),
      ("version", link.app.version), ("kind", link.app.kind)]:
    if value.len > 0:
      app[key] = %value
  let body = %*{"app": app}
  if link.coworld.id.len > 0:
    body["coworld"] = %*{"id": link.coworld.id}
    if link.coworld.league.len > 0:
      body["coworld"]["league"] = %link.coworld.league
  if link.guide.len > 0:
    body["guide"] = %link.guide
  let
    sensors = newJArray()
    actuators = newJArray()
  for sensor in link.sensors.values:
    let entry = %*{"name": sensor.name, "description": sensor.description}
    if sensor.subscribe != nil:
      entry["subscribe"] = %*{"reports": $sensor.subscribe.reports,
        "min_interval_ms": sensor.subscribe.minIntervalMs}
    if sensor.pull != nil:
      entry["pull"] = newJObject()
      if sensor.pull.args != nil:
        entry["pull"]["args"] = sensor.pull.args
    if sensor.value != nil:
      entry["value"] = sensor.value
    sensors.add entry
  for actuator in link.actuators.values:
    let entry = %*{"name": actuator.name,
      "description": actuator.description}
    if actuator.args != nil:
      entry["args"] = actuator.args
    if actuator.result != nil:
      entry["result"] = actuator.result
    actuators.add entry
  body["sensors"] = sensors
  body["actuators"] = actuators
  $body

# The connection

proc release(link: AideLink) =
  ## Lets go of the socket and of a request still under way.
  if link.connected:
    link.connected = false
    link.socket.close()
  if link.requesting:
    link.requesting = false
    link.request.cancel()

proc sendFailed(link: AideLink, error: AideFailure) =
  ## The oldest message will not be taken: the host is told, once.
  link.events.add AideEvent(kind: AideSendFailed,
    pending: link.outbox[0].pending, error: error)
  link.outbox.delete(0)

proc sendRefused(link: AideLink, error: AideFailure) =
  ## What becomes of the message on its way after a delivery did not work.
  template message(): untyped = link.outbox[0]
  message.inFlight = false
  message.waitsForCogent = false
  let now = clock()
  if error.kind == "starting":
    # Not delivered: the workspace is being woken. Asked again when the
    # relay says, or sooner when the cogent arrives.
    if message.startedAt == 0:
      message.startedAt = now
    inc message.starting
    let left = message.startedAt + StartingDeadline - now
    if message.starting >= StartingAttempts or left <= 0:
      link.sendFailed(error)
    else:
      message.waitsForCogent = true
      message.retryAt = now + min(left, max(StartingRetry,
        error.data{"retry_after_ms"}.getFloat / 1000))
  elif error.kind.retryable and message.attempt + 1 < DeliveryAttempts:
    # The same id again is safe whatever happened: the cogent treats a
    # repeated id as the same request.
    inc message.attempt
    message.retryAt = now + min(float(1 shl message.attempt), 15.0)
  else:
    link.sendFailed(error)

proc drop(link: AideLink, why: string, error = AideFailure()) =
  ## Ends the current attempt and schedules the next.
  inc link.attempt
  link.opening = false
  link.release()
  link.inbox.setLen(0)
  link.ended = none(string)
  link.calls.clear()
  link.subscriptions.clear()
  link.acts.clear()
  link.hello = Hello()
  link.reading = false
  link.presence = PresenceUnknown
  if link.outbox.len > 0:
    if link.outbox[0].inFlight:
      link.sendRefused(failure("transport_unavailable",
        "The connection to your workspace was lost."))
    elif link.outbox[0].waitsForCogent:
      # The next connection asks at once.
      link.outbox[0].retryAt = 0
  if link.foundWorkspace:
    # It may have been reset since: look it up again.
    link.workspaceId = ""
  link.state = AideConnection(socket: AideConnecting, error: error)
  link.note = why
  link.retryAt = clock() + link.delay
  link.delay = min(link.delay * 2, LastRetry)

proc sendHello(link: AideLink) =
  link.hello.retryAt = 0
  let frame = "{\"jsonrpc\":\"2.0\",\"id\":" & escapeJson(link.hello.id) &
    ",\"method\":\"hello\",\"params\":" & link.hello.text & "}"
  if not link.fits(frame):
    link.state.ready = false
    link.state.episode = none(AideEpisode)
    link.state.error = failure("too_large",
      "This app's registration does not fit in one frame.")
    return
  link.ask(CallHello, link.hello.id, "hello", link.hello.text)

proc greet(link: AideLink) =
  ## Sends `hello`. A later one replaces it; an unanswered one that says the
  ## same is the same request and keeps its id.
  let text = link.registration()
  link.registrationChanged = false
  var id = newId()
  if link.hello.id.len > 0 and not link.hello.answered and
      link.hello.text == text:
    id = link.hello.id
  elif link.hello.id.len > 0:
    link.calls.del(link.hello.id)
  link.hello = Hello(id: id, text: text, startedAt: clock())
  link.sendHello()

proc helloRefused(link: AideLink, error: AideFailure) =
  let now = clock()
  link.state.ready = false
  link.state.episode = none(AideEpisode)
  if error.kind == "starting" and link.hello.starting + 1 < StartingAttempts and
      now - link.hello.startedAt < StartingDeadline:
    # Presence turning true sends its own `hello`, which replaces this one.
    inc link.hello.starting
    link.state.workspace = "starting"
    link.hello.retryAt = now + max(StartingRetry,
      error.data{"retry_after_ms"}.getFloat / 1000)
  elif error.kind.retryable and link.hello.attempt + 1 < DeliveryAttempts:
    inc link.hello.attempt
    link.hello.retryAt = now + min(float(1 shl link.hello.attempt), 15.0)
  elif error.kind in ["paused", "gone"]:
    link.state.workspace = error.kind
  else:
    link.state.error = error

# Chat

proc has(node: JsonNode, key: string, kind: JsonNodeKind): bool =
  node{key} != nil and node{key}.kind == kind

proc isMessage(node: JsonNode): bool =
  node.has("seq", JInt) and node["seq"].getInt >= 1 and
    node.has("role", JString) and node.has("text", JString)

proc toMessage(node: JsonNode): AideMessage =
  AideMessage(seq: node["seq"].getInt, role: node["role"].getStr,
    text: node["text"].getStr, at: node{"at"}.getStr,
    asks: node{"asks"}.getBool)

proc append(link: AideLink, message: AideMessage) =
  link.said.add message
  link.lastSeq = message.seq
  link.events.add AideEvent(kind: AideMessageAdded, message: message)

proc drain(link: AideLink, all: bool) =
  ## Takes pushed messages that now follow the last one; with `all`, those
  ## past a gap the history did not fill.
  for seq in sorted(toSeq(link.ahead.keys)):
    if seq <= link.lastSeq:
      link.ahead.del(seq)
    elif seq == link.lastSeq + 1 or all:
      link.append(link.ahead[seq])
      link.ahead.del(seq)
    else:
      break

proc setBusy(link: AideLink, busy: JsonNode) =
  if busy == nil or busy.kind != JBool or busy.getBool == link.talk.busy:
    return
  link.talk.busy = busy.getBool
  if not link.talk.busy:
    link.talk.activity = ""
  link.events.add AideEvent(kind: AideChatChanged)

proc readHistory(link: AideLink) =
  link.readAgain = false
  link.ask(CallHistory, newId(), "chat.history",
    $(%*{"after_seq": link.lastSeq}))

proc catchUp(link: AideLink) =
  ## Reads the history after the last message held, page by page.
  if link.reading:
    link.readAgain = true
  else:
    link.reading = true
    link.readHistory()

proc greeted(link: AideLink, chat: JsonNode) =
  ## The cogent answered a `hello`: the thread it chose, and whatever was
  ## said while this app was away.
  let thread = chat{"thread"}.getStr
  if thread != link.talk.thread:
    link.talk.thread = thread
    link.said.setLen(0)
    link.ahead.clear()
    # A thread joined for the first time is read from its newest messages.
    link.lastSeq = max(0, chat{"last_seq"}.getInt - link.recent)
    link.events.add AideEvent(kind: AideChatChanged)
  link.setBusy(chat{"busy"})
  link.catchUp()

proc historyRead(link: AideLink, page: JsonNode) =
  var added = 0
  for node in page{"messages"}.getElems:
    if node.isMessage and node["seq"].getInt > link.lastSeq:
      link.append(node.toMessage)
      inc added
  link.setBusy(page{"busy"})
  link.drain(false)
  if (page{"more"}.getBool and added > 0) or link.readAgain:
    link.readHistory()
  else:
    # The history is the record: what it did not list between here and a
    # pushed message does not exist.
    link.drain(true)
    link.reading = false

proc send*(link: AideLink, text: string, context: JsonNode = nil): string =
  ## Sends the person's message and returns its id. `context` is an optional
  ## object saying what they have in front of them. The message is in
  ## `pending` until the cogent has it, and then arrives as an
  ## `AideMessageAdded` like any other. It is delivered again under one id
  ## while the workspace starts or the connection fails; one the cogent will
  ## not take comes back as an `AideSendFailed`. If the cogent's newest
  ## message asks, this is the answer.
  let params = %*{"text": text}
  if context != nil:
    params["context"] = context
  result = newId()
  link.outbox.add Outgoing(
    pending: AidePending(id: result, text: text, context: context,
      at: now().utc.format("yyyy-MM-dd'T'HH:mm:ss'Z'")),
    frame: $(%*{"jsonrpc": "2.0", "id": result, "method": "chat.send",
      "params": params}))

proc cancel*(link: AideLink) =
  ## Stops the cogent's work on the thread's newest message.
  if link.state.socket == AideBound:
    link.ask(CallCancel, newId(), "chat.cancel", "{}")

proc deliver(link: AideLink) =
  ## Messages are delivered one at a time, in the order they were sent.
  while link.outbox.len > 0 and not link.outbox[0].inFlight and
      clock() >= link.outbox[0].retryAt:
    if not link.fits(link.outbox[0].frame):
      link.sendFailed(failure("too_large",
        "Message too large. Shorten it and send again."))
      continue
    link.outbox[0].inFlight = true
    link.calls[link.outbox[0].pending.id] = Call(kind: CallSend,
      deadline: clock() + RequestTimeout)
    link.transmit(link.outbox[0].frame)

proc answered(link: AideLink, id: string, frame: JsonNode) =
  ## An answer to a request of ours, or `frame` nil when none came in time.
  var call: Call
  if not link.calls.pop(id, call):
    return
  var error: AideFailure
  if frame == nil:
    error = failure("transport_unavailable",
      "Your workspace did not answer in time.")
  elif frame.hasKey("error"):
    error = failureOf(frame["error"])
  let answer = frame{"result"}
  case call.kind
  of CallHello:
    if id != link.hello.id:
      discard
    elif error.kind.len > 0:
      link.helloRefused(error)
    elif link.presence == CogentAway:
      discard
    else:
      link.hello.answered = true
      link.state.ready = true
      link.state.workspace = ""
      link.state.error = AideFailure()
      link.state.episode = parseEpisode(answer{"episode"})
      link.greeted(answer{"chat"})
  of CallHistory:
    if error.kind.len > 0:
      # The next `hello`, or the next skipped `seq`, reads it again.
      link.reading = false
      link.noteRefusal(error.kind)
    else:
      link.historyRead(answer)
  of CallSend:
    if link.outbox.len == 0 or link.outbox[0].pending.id != id:
      discard
    elif error.kind.len > 0:
      link.noteRefusal(error.kind)
      link.sendRefused(error)
    else:
      link.outbox.delete(0)
  of CallCancel:
    link.noteRefusal(error.kind)

proc notified(link: AideLink, name: string, params: JsonNode) =
  case name
  of "aide.presence":
    if not params.has("present", JBool):
      return
    let first = link.presence == PresenceUnknown
    link.presence = if params["present"].getBool: CogentHere else: CogentAway
    link.state.present = link.presence == CogentHere
    # Every word on presence ends every subscription: the cogent left, or the
    # one there now is a new connection.
    link.subscriptions.clear()
    if link.presence == CogentAway:
      if not first:
        if link.hello.id.len > 0:
          link.calls.del(link.hello.id)
        link.hello = Hello()
      link.state.ready = false
      link.state.episode = none(AideEpisode)
      return
    link.state.workspace = ""
    # The relay's first word on presence needs no `hello`: the one sent at
    # the binding is already on its way.
    if first:
      return
    link.state.ready = false
    link.state.episode = none(AideEpisode)
    link.greet()
    # After the `hello`, so that a message that waited for the cogent
    # follows it.
    if link.outbox.len > 0 and link.outbox[0].waitsForCogent:
      link.outbox[0].retryAt = 0
  of "chat.message", "chat.state":
    let thread = params{"thread"}.getStr
    if thread.len > 0 and link.talk.thread.len > 0 and
        thread != link.talk.thread:
      return
    if name == "chat.state":
      let
        error = params{"error"}
        before = link.talk
      link.talk.busy = params{"busy"}.getBool
      link.talk.activity = params{"activity"}.getStr
      link.talk.error =
        if error != nil and error.kind == JObject:
          failure(error{"code"}.getStr, error{"message"}.getStr, error)
        else: AideFailure()
      if link.talk != before:
        link.events.add AideEvent(kind: AideChatChanged)
      return
    let message = params{"message"}
    if not message.isMessage or message["seq"].getInt <= link.lastSeq:
      return
    if message["seq"].getInt == link.lastSeq + 1:
      link.append(message.toMessage)
      link.drain(false)
    else:
      # A `seq` was skipped: the history has what was not pushed.
      link.ahead[message["seq"].getInt] = message.toMessage
      link.catchUp()
  else:
    discard

# What the cogent asks

proc answerTo(link: AideLink, id: JsonNode,
    work: proc(): JsonNode): string =
  ## The answer to a request, as the text of its frame: what `work` returns,
  ## or the refusal it raised.
  try:
    result = resultFrame(id, work())
    if not link.fits(result):
      result = errorFrame(id, "too_large",
        "The answer does not fit in one frame.")
  except AideError as error:
    result = errorFrame(id,
      if error.kind in RefusalKinds: error.kind else: "failed",
      error.msg, error.data)
  except CatchableError as error:
    result = errorFrame(id, "failed", error.msg)

proc arguments(params: JsonNode): JsonNode =
  result = params{"args"}
  if result == nil:
    result = newJObject()

proc named(params: JsonNode, key: string): string =
  ## What a request named, for the message of a refusal.
  if params{key} == nil: "null" else: $params{key}

proc beginSense(link: AideLink, subscription: Subscription) =
  ## Starts a frame in the link's reusable output buffer.
  link.senseFrame.setLen(0)
  link.senseFrame.add "{\"jsonrpc\":\"2.0\",\"id\":\""
  link.senseFrame.add newId()
  link.senseFrame.add "\",\"method\":\"sense\",\"params\":{\"sensor\":"
  escapeJson(subscription.sensor.name, link.senseFrame)
  link.senseFrame.add ",\"seq\":"
  link.senseFrame.addInt(subscription.seq + 1)

proc encodeEvents(link: AideLink, subscription: Subscription, count: int): bool =
  ## Encodes a batch that fits the relay limit without copying oversized events.
  link.beginSense(subscription)
  link.senseFrame.add ",\"events\":["
  for index in 0 ..< count:
    if index > 0:
      link.senseFrame.add ','
    if link.senseFrame.len + subscription.events[index].len > link.maxMessageBytes:
      return false
    link.senseFrame.add subscription.events[index]
  link.senseFrame.add "],\"dropped\":"
  link.senseFrame.addInt(subscription.dropped)
  link.senseFrame.add "}}"
  link.fits(link.senseFrame)

proc push(link: AideLink, subscription: Subscription) =
  ## Pushes when the interval allows, and never twice within it.
  let
    sensor = subscription.sensor
    now = clock()
  if sensor.subscribe.reports == ReportsState:
    if not subscription.due or now < max(subscription.pushedAt,
        subscription.readAt) + subscription.interval:
      return
    subscription.due = false
    subscription.readAt = now
    try:
      let reading = sensor.subscribe.read()
      # A read can call back into the SDK or remove this subscription.
      if sensor.held != subscription:
        return
      link.readingJson.setLen(0)
      link.readingJson.toUgly(reading)
    except CatchableError as error:
      link.fault("failed", "The sensor " & sensor.name &
        " could not be read: " & error.msg)
      return
    # The reading is compared as JSON text with the one last pushed: only a
    # different one goes.
    if subscription.last == link.readingJson:
      return
    link.beginSense(subscription)
    link.senseFrame.add ",\"value\":"
    if link.senseFrame.len + link.readingJson.len + 2 > link.maxMessageBytes:
      if link.readingJson.len > link.maxMessageBytes:
        link.readingJson = ""
      link.fault("too_large", "A reading of the sensor " & sensor.name &
        " does not fit in one frame.")
      return
    link.senseFrame.add link.readingJson
    link.senseFrame.add "}}"
    link.transmit(link.senseFrame)
    inc subscription.seq
    swap(subscription.last, link.readingJson)
    subscription.pushedAt = now
    return
  if now < subscription.pushedAt + subscription.interval:
    return
  while subscription.events.len > 0:
    # As many of the oldest as one frame holds; the rest wait for the next
    # interval.
    var count = subscription.events.len
    while count > 0 and not link.encodeEvents(subscription, count):
      count = count div 2
    if count == 0:
      subscription.events.delete(0)
      inc subscription.dropped
      link.fault("too_large", "An event of the sensor " & sensor.name &
        " does not fit in one frame.")
      continue
    link.transmit(link.senseFrame)
    subscription.events.delete(0 .. count - 1)
    subscription.dropped = 0
    inc subscription.seq
    subscription.pushedAt = now
    break

proc requested(link: AideLink, id: JsonNode, name: string,
    params: JsonNode) =
  case name
  of "act":
    # A repeated id is the same request: it gets the first answer again,
    # and the actuator is not run again.
    let key = $id
    if key notin link.acts:
      link.acts[key] = link.answerTo(id, proc(): JsonNode =
        let actuator = link.actuators.getOrDefault(params{"actuator"}.getStr)
        if actuator == nil:
          raise newAideError("not_found", "This app has no actuator named " &
            params.named("actuator") & ".")
        result = newJObject()
        let said = actuator.run(params.arguments)
        if said != nil:
          result["result"] = said)
      if link.acts.len > RememberedActs:
        for oldest in link.acts.keys:
          link.acts.del(oldest)
          break
    link.transmit(link.acts[key])
  of "pull":
    link.transmit(link.answerTo(id, proc(): JsonNode =
      let sensor = link.sensors.getOrDefault(params{"sensor"}.getStr)
      if sensor == nil or sensor.pull == nil:
        raise newAideError("not_found", "This app has no sensor named " &
          params.named("sensor") & " to pull.")
      let value = sensor.pull.read(params.arguments)
      %*{"value": (if value == nil: newJNull() else: value)}))
  of "subscribe":
    let
      sensor = link.sensors.getOrDefault(params{"sensor"}.getStr)
      asked = params{"interval_ms"}
    if sensor == nil or sensor.subscribe == nil:
      link.transmit(errorFrame(id, "not_found",
        "This app has no sensor named " & params.named("sensor") &
          " to subscribe to."))
      return
    if asked != nil and (asked.kind notin {JInt, JFloat} or
        asked.getFloat < 0):
      link.transmit(errorFrame(id, "invalid",
        "interval_ms must be a number of milliseconds, zero or more."))
      return
    # A second subscribe replaces the first. Events not pushed yet are still
    # owed.
    let
      before = link.subscriptions.getOrDefault(sensor.name)
      subscription = Subscription(sensor: sensor, due: true,
        pushedAt: -Inf, readAt: -Inf)
    if before != nil:
      subscription.events = before.events
      subscription.dropped = before.dropped
    var kept = %sensor.subscribe.minIntervalMs
    if asked != nil and asked.getFloat > kept.getFloat:
      kept = asked
    subscription.interval = kept.getFloat / 1000
    link.subscriptions[sensor.name] = subscription
    link.transmit(resultFrame(id, %*{"interval_ms": kept}))
    # A state sensor is pushed once at once; an events sensor when it has
    # events.
    link.push(subscription)
  of "unsubscribe":
    link.subscriptions.del(params{"sensor"}.getStr)
    link.transmit(resultFrame(id, newJObject()))
  else:
    link.transmit(errorFrame(id, "unsupported",
      "This app does not know the method " & name & "."))

proc binding(link: AideLink, frame: JsonNode) =
  ## The relay's first frame, once it has accepted the credential.
  let limit = frame{"binding", "max_message_bytes"}
  if limit == nil or limit.kind != JInt:
    link.drop("The workspace relay did not bind the connection.")
    return
  link.maxMessageBytes = limit.getInt
  link.opening = false
  link.delay = FirstRetry
  link.refused = ""
  link.state = AideConnection(socket: AideBound)
  # `hello` is the first frame after the binding; whatever waited for a
  # socket follows it.
  link.greet()

proc receive(link: AideLink, text: string) =
  ## One frame to whoever it is for.
  var frame: JsonNode
  try:
    frame = parseJson(text)
  except CatchableError:
    return
  if frame.kind != JObject:
    return
  if link.state.socket != AideBound:
    link.binding(frame)
    return
  if frame{"jsonrpc"}.getStr != "2.0":
    return
  let
    id = frame{"id"}
    name = frame{"method"}
  var params = frame{"params"}
  if params == nil or params.kind != JObject:
    params = newJObject()
  if name != nil and name.kind == JString:
    # Every frame has an id, so the method alone says which are
    # notifications; every other method is a request.
    if name.getStr in ["chat.message", "chat.state", "aide.presence"]:
      link.notified(name.getStr, params)
    elif id != nil and id.kind in {JString, JInt, JFloat}:
      link.requested(id, name.getStr, params)
  elif id != nil and id.kind == JString:
    link.answered(id.getStr, frame)

proc connect(link: AideLink) =
  ## Opens the socket to the workspace's relay. Its first frame is the
  ## credential, and nothing follows it until the relay binds.
  let attempt = link.attempt
  template current(): bool = link.attempt == attempt and not link.closed
  link.note = "Connecting to your cogent..."
  var url: string
  try:
    url = socketUrl(link.server, link.workspaceId)
  except WorkspaceError as error:
    link.drop(error.msg)
    return
  let
    socket = openWebSocket(url, noDelay = true, protocols = [Subprotocol])
    token = link.token
  link.socket = socket
  link.connected = true
  socket.onOpen = proc() =
    if current:
      socket.send($(%*{"auth": {"token": token}}))
  # Queue messages so the app's handlers run in `processPending`.
  socket.onMessage = proc(text: string, kind: WebSocketMessageKind) =
    if current and kind == Utf8Message:
      link.inbox.add text
  socket.onError = proc(message: string) =
    if current:
      link.connected = false
      link.ended = some(message)
  socket.onClose = proc() =
    if current and link.connected:
      link.connected = false
      link.ended = some(
        if link.state.socket == AideBound:
          "The connection to your cogent closed."
        else:
          # The relay closes a socket whose credential it does not take.
          # windy does not say with which code a socket closed, so this may
          # also be a relay that restarted.
          "The workspace relay closed the connection before binding it. " &
            "If this goes on, run `softmax login`.")

proc lookUp(link: AideLink, verb, url, body: string,
    answered: proc(workspace: Option[Workspace])) =
  ## One request to the platform about the account's workspace.
  let attempt = link.attempt
  template current(): bool = link.attempt == attempt and not link.closed
  var headers = @[HttpHeader(key: "Authorization",
    value: "Bearer " & link.token)]
  if body.len > 0:
    headers.add HttpHeader(key: "Content-Type", value: "application/json")
  let request = startHttpRequest(url, verb, headers, body)
  link.request = request
  link.requesting = true
  request.onError = proc(message: string) =
    if current:
      link.requesting = false
      link.drop(message)
  request.onResponse = proc(response: HttpResponse) =
    if not current:
      return
    link.requesting = false
    var workspace: Option[Workspace]
    try:
      workspace = workspaceOf(response.code, response.body)
    except SignedOutError:
      link.refused = link.token
      link.drop("Not signed in to Softmax. Run `softmax login`.",
        failure("unauthorized", "Softmax refused the credential."))
      return
    except CatchableError as error:
      link.drop(error.msg)
      return
    answered(workspace)

proc start(link: AideLink) =
  ## One connection, from the credential to the socket's end. A newer
  ## attempt, or `close`, makes this one's callbacks do nothing.
  link.token = link.credential()
  if link.token.len == 0 or link.token == link.refused or
      not link.token.allCharsInSet({'!' .. '~'}):
    # None, one Softmax has refused, or one that could not be a request
    # header. Asked again later: `softmax login` may have run since.
    link.drop("Not signed in to Softmax. Run `softmax login`.",
      failure("unauthorized",
        if link.token.len > 0 and link.token == link.refused:
          "Softmax refused the credential."
        else: "There is no credential to connect with."))
    return
  link.opening = true
  link.openingAt = clock()
  if link.workspaceId.len > 0:
    link.connect()
    return
  link.note = "Finding your cogent..."
  link.lookUp("GET", lookupUrl(link.server), "",
    proc(found: Option[Workspace]) =
      if found.isNone:
        link.drop("This Softmax account has no cogent yet. " &
          "Start one at softmax.com.")
        return
      proc use(workspace: Workspace) =
        link.workspaceId = workspace.id
        link.foundWorkspace = true
        link.connect()
      if not found.get.stopped:
        use(found.get)
        return
      link.note = "Waking your cogent..."
      var url: string
      try:
        url = resumeUrl(link.server, found.get)
      except WorkspaceError as error:
        link.drop(error.msg)
        return
      link.lookUp("PUT", url, ResumeBody,
        proc(resumed: Option[Workspace]) =
          if resumed.isNone:
            link.drop("Softmax resumed no workspace.")
          else:
            use(resumed.get)))

proc openAide*(app: AideApp, coworld = AideCoworld(), guide = "",
    credential: AideCredential = nil, server = softmaxServer(),
    workspaceId = softmaxWorkspace(), recent = 200): AideLink =
  ## Starts a link between `app` and the cogent of the person `credential`
  ## belongs to. The host polls Windy and calls `processPending` each frame.
  ##
  ## `guide` is prose for the cogent: what the app is, what the person does
  ## in it, how to use its sensors and actuators. `credential` is asked
  ## before every connection; without one it is `softmaxCredential`, what
  ## `softmax login` saved. The account's workspace is looked up on `server`
  ## unless `workspaceId` names it. A `server` that is a WebSocket address
  ## (`ws://127.0.0.1:8787`) is a relay itself, such as a local stand-in,
  ## and needs a `workspaceId`. `recent` is how many of the newest messages
  ## are read from a thread when the link first joins it.
  if app.id.len == 0:
    raise newException(ValueError, "An app needs an id")
  if guide.len > GuideLimit:
    raise newException(ValueError, "The guide is longer than 32 KiB")
  result = AideLink(app: app, coworld: coworld, guide: guide,
    server: server.strip(leading = false, chars = {'/'}),
    workspaceId: workspaceId, credential: credential, recent: recent,
    delay: FirstRetry, note: "Connecting to your cogent...",
    pendingSensors: newSeqOfCap[Subscription](4),
    readingJson: newStringOfCap(256), senseFrame: newStringOfCap(256))
  let server = result.server
  if credential == nil:
    result.credential = proc(): string = softmaxCredential(server)
  if server.isRelay:
    if workspaceId.len == 0:
      raise newException(ValueError, "A relay's address needs a workspace " &
        "id: set SOFTMAX_WORKSPACE_ID")
  elif not (server.startsWith("http://") or server.startsWith("https://")):
    raise newException(ValueError,
      "The Softmax server is an http(s) address, or a relay's ws(s) one")
  result.shown = (result.state, result.status)

proc close*(link: AideLink) =
  ## Ends the link for good.
  if link == nil or link.closed:
    return
  link.closed = true
  inc link.attempt
  link.release()
  link.calls.clear()
  link.subscriptions.clear()
  link.state = AideConnection(socket: AideClosed)
  link.note = "Closed."

proc pushSubscriptions(link: AideLink) =
  ## A sensor read can change the table or reenter this loop.
  var pending = move link.pendingSensors
  defer:
    pending.setLen(0)
    link.pendingSensors = move pending
  for subscription in link.subscriptions.values:
    pending.add subscription
  for subscription in pending:
    if subscription.sensor.held == subscription:
      link.push(subscription)

proc processPending*(link: AideLink) =
  ## Processes queued messages and protocol timers after the host polls Windy.
  if link == nil or link.closed:
    return
  let attempt = link.attempt
  for text in move link.inbox:
    if link.attempt != attempt:
      break
    link.receive(text)
  if link.attempt == attempt and link.ended.isSome:
    link.drop(link.ended.get)
  let now = clock()
  if link.state.socket == AideBound:
    var expired: seq[string]
    for id, call in link.calls:
      if now >= call.deadline:
        expired.add id
    for id in expired:
      link.answered(id, nil)
    # With the cogent away there is nobody to tell, and a request would wake
    # the workspace: the `hello` sent when presence turns true carries the
    # registration as it is then. Several changes in one frame make one.
    if link.registrationChanged:
      link.registrationChanged = false
      if link.presence != CogentAway:
        link.greet()
    elif link.hello.retryAt > 0 and now >= link.hello.retryAt:
      link.sendHello()
    link.deliver()
    link.pushSubscriptions()
  elif link.opening:
    if now - link.openingAt > OpeningTimeout:
      link.drop("Connecting to your cogent timed out.")
  elif now >= link.retryAt:
    link.start()
  let shown = (link.state, link.status)
  if shown != link.shown:
    link.shown = shown
    link.events.add AideEvent(kind: AideConnectionChanged)

proc pump*(link: AideLink) {.deprecated:
    "Poll Windy in the host loop and call processPending()".} =
  ## Processes pending protocol work after the host polls Windy.
  link.processPending()
