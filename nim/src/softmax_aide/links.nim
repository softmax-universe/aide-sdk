## The frontend side of AIDE 1.0.0 for a program with a frame loop: open a
## link, call `pump` every frame, and take what arrived from `events`.
##
## Nothing here blocks and nothing calls back. A link finds the account's
## workspace, wakes it when it is stopped, binds a WebSocket to its relay and
## opens another after every loss. AIDE does not replay what a closed
## connection missed, so read state again on each `AideBound`.
##
## The network is windy's: its WebSocket and HTTP requests, the same ones a
## game already uses, on every platform windy runs on. This module is only
## the protocol. The socket offers the AIDE subprotocol and sends no request
## header, which no browser could: it says who it is in its first frame.

import std/[json, monotimes, options, strutils, sysrand, tables]
import windy
import workspaces

const
  Subprotocol = "aide.1.0.0"
  # The relay expires a request after 30 seconds; a little longer here so
  # its own answer wins when both would fire.
  CallTimeout = 35.0
  OpeningTimeout = 30.0
  FirstRetry = 1.0
  LastRetry = 30.0
  # The contract's message limit, for a binding frame that names none.
  DefaultMaxMessageBytes = 1024 * 1024

type
  AideError* = object
    ## A refused or failed request.
    code*: int
    kind*: string ## `error.data.code` (`starting`, `paused`, `forbidden`,
                  ## ...), or `closed`, `timeout`, `too_large` from here.
    message*: string
    retryAfterMs*: int
    reason*, until*: string ## With `inference_unavailable`.
  AideEventKind* = enum
    AideBound        ## A connection is bound: read state again.
    AideLost         ## The bound connection ended; another is on its way.
    AideResult       ## A call's answer, under the call's id.
    AideRefusal      ## A call's refusal or failure, under the call's id.
    AideNotification ## Something the workspace says unasked.
    AideRequest      ## Something the workspace asks: `reply` or `refuse`.
  AideEvent* = object
    kind*: AideEventKind
    id*: string     ## The call answered, or the request to answer.
    name*: string   ## The method called, notified or requested.
    data*: JsonNode ## The result, or the notification's or request's params.
    error*: AideError
  AideScope* = object
    ## Where a session belongs. Without a coworld, the workspace itself.
    coworld*, league*: string
  Call = object
    name: string
    deadline: float
  AideLink* = ref object
    server, token, workspaceId: string
    foundWorkspace: bool
    socket: WebSocketHandle
    request: HttpRequestHandle
    connected, requesting: bool
    events*: seq[AideEvent] ## What arrived, oldest first. Take with `take`.
    status*: string         ## Where the link is, in words for the player.
    bound*: bool            ## Calls can be made.
    signedOut*: bool        ## Softmax refused the credential. No retry.
    closed, opening: bool
    attempt, maxMessageBytes: int
    calls: Table[string, Call]
    retryAt, delay, openingAt: float

proc clock(): float =
  float(getMonoTime().ticks) / 1_000_000_000

proc newRequestId*(): string =
  ## A random UUID, which every AIDE request id must be.
  var bytes = urandom(16)
  bytes[6] = (bytes[6] and 0x0F) or 0x40
  bytes[8] = (bytes[8] and 0x3F) or 0x80
  for index, byte in bytes:
    if index in [4, 6, 8, 10]:
      result.add '-'
    result.add toHex(int(byte), 2).toLowerAscii()

proc toJson*(scope: AideScope): JsonNode =
  if scope.coworld.len == 0:
    %*{"scope": "workspace", "coworld": nil, "league": nil}
  else:
    %*{"scope": "coworld", "coworld": scope.coworld, "league": scope.league}

proc refusal(kind, message: string): AideError =
  AideError(code: -32000, kind: kind, message: message)

proc refusalOf(error: JsonNode): AideError =
  let data = error{"data"}
  AideError(
    code: error{"code"}.getInt(-32603),
    kind: data{"code"}.getStr,
    message: error{"message"}.getStr("The workspace refused the request"),
    retryAfterMs: data{"retry_after_ms"}.getInt,
    reason: data{"reason"}.getStr,
    until: data{"until"}.getStr
  )

proc release(link: AideLink) =
  ## Lets go of the socket and of a request still under way.
  if link.connected:
    link.connected = false
    link.socket.close()
  if link.requesting:
    link.requesting = false
    link.request.cancel()

proc drop(link: AideLink, why: string) =
  ## Ends the current attempt and schedules the next.
  inc link.attempt
  link.opening = false
  link.release()
  for id, call in link.calls:
    link.events.add AideEvent(kind: AideRefusal, id: id, name: call.name,
      error: refusal("closed", "The connection to the cogent closed"))
  link.calls.clear()
  if link.bound:
    link.bound = false
    link.events.add AideEvent(kind: AideLost,
      error: refusal("closed", why))
  if link.foundWorkspace:
    # It may have been reset since: look it up again.
    link.workspaceId = ""
  link.status = why
  link.retryAt = clock() + link.delay
  link.delay = min(link.delay * 2, LastRetry)

proc route(link: AideLink, text: string) =
  ## One frame to whoever it is for: the call waiting on its id, or the host.
  var frame: JsonNode
  try:
    frame = parseJson(text)
  except CatchableError:
    return
  if frame.kind != JObject:
    return
  let
    name = frame{"method"}.getStr
    id = frame{"id"}.getStr
  if name.len > 0 and id.len > 0:
    link.events.add AideEvent(kind: AideRequest, id: id, name: name,
      data: frame{"params"})
  elif name.len > 0:
    link.events.add AideEvent(kind: AideNotification, name: name,
      data: frame{"params"})
  elif id in link.calls:
    var call: Call
    discard link.calls.pop(id, call)
    if frame.hasKey("error"):
      link.events.add AideEvent(kind: AideRefusal, id: id, name: call.name,
        error: refusalOf(frame["error"]))
    else:
      link.events.add AideEvent(kind: AideResult, id: id, name: call.name,
        data: frame{"result"})

proc connect(link: AideLink) =
  ## Opens the socket to the workspace's relay. Its first frame binds it.
  let attempt = link.attempt
  template current(): bool = link.attempt == attempt and not link.closed
  link.status = "Connecting to your cogent..."
  var url: string
  try:
    # http becomes ws and https becomes wss.
    url = "ws" & link.server[4 .. ^1] & "/observatory/v2/workspaces/" &
      segment(link.workspaceId) & "/aide/1.0.0/frontend"
  except WorkspaceError as error:
    link.drop(error.msg)
    return
  let socket = openWebSocket(url, protocols = [Subprotocol])
  link.socket = socket
  link.connected = true
  socket.onOpen = proc() =
    # The socket sends no request header, so its first frame is the
    # credential. The relay binds the connection once it knows whose it is.
    if current:
      socket.send($(%*{"auth": {"token": link.token}}))
  socket.onMessage = proc(text: string, kind: WebSocketMessageKind) =
    if not current:
      return
    if link.bound:
      link.route(text)
      return
    var binding: JsonNode
    try:
      binding = parseJson(text){"binding"}
    except CatchableError:
      binding = nil
    if binding == nil:
      link.drop("The workspace relay did not bind the connection.")
      return
    link.maxMessageBytes =
      binding{"max_message_bytes"}.getInt(DefaultMaxMessageBytes)
    link.opening = false
    link.bound = true
    link.delay = FirstRetry
    link.status = "Connected to your cogent."
    link.events.add AideEvent(kind: AideBound)
  socket.onError = proc(message: string) =
    if current:
      link.connected = false
      link.drop(message)
  socket.onClose = proc() =
    if current:
      link.connected = false
      link.drop("The connection to your cogent closed.")

proc ask(link: AideLink, verb, url, body: string,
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
      link.signedOut = true
      link.drop("Not signed in to Softmax. Run `softmax login`.")
      return
    except CatchableError as error:
      link.drop(error.msg)
      return
    answered(workspace)

proc start(link: AideLink) =
  ## One connection, from finding the workspace to the socket's end. A newer
  ## attempt, or `close`, makes this one's callbacks do nothing.
  link.opening = true
  link.openingAt = clock()
  if link.workspaceId.len > 0:
    link.connect()
    return
  link.status = "Finding your cogent..."
  link.ask("GET", lookupUrl(link.server), "",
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
      link.status = "Waking your cogent..."
      var url: string
      try:
        url = resumeUrl(link.server, found.get)
      except WorkspaceError as error:
        link.drop(error.msg)
        return
      link.ask("PUT", url, ResumeBody,
        proc(resumed: Option[Workspace]) =
          if resumed.isNone:
            link.drop("Softmax resumed no workspace.")
          else:
            use(resumed.get)))

proc openAide*(token: string, server = softmaxServer(),
    workspaceId = ""): AideLink =
  ## Starts a link to the workspace of the account `token` belongs to, or to
  ## `workspaceId` when the host already knows it. Returns at once: `pump`
  ## does the work and `status` says how far it is.
  result = AideLink(server: server.strip(leading = false, chars = {'/'}),
    token: token, workspaceId: workspaceId, delay: FirstRetry,
    maxMessageBytes: DefaultMaxMessageBytes)
  if not (result.server.startsWith("http://") or
      result.server.startsWith("https://")):
    raise newException(ValueError, "The Softmax server is an http(s) address")
  if token.len == 0 or not token.allCharsInSet({'!' .. '~'}):
    # None, or one that could not be a request header.
    result.signedOut = true
    result.status = "Not signed in to Softmax. Run `softmax login`."

proc close*(link: AideLink) =
  ## Ends the link for good. Calls still open get no answer.
  if link == nil or link.closed:
    return
  link.closed = true
  link.bound = false
  inc link.attempt
  link.calls.clear()
  link.release()

proc pump*(link: AideLink) =
  ## Moves the link along. Call it every frame; it never waits.
  if link == nil or link.closed:
    return
  when not defined(emscripten) and not defined(windows):
    # A windowed program's pollEvents does this too; twice does no harm.
    pollHttp()
  let now = clock()
  if link.opening:
    if now - link.openingAt > OpeningTimeout:
      link.drop("Connecting to your cogent timed out.")
  elif link.bound:
    var expired: seq[string]
    for id, call in link.calls:
      if now >= call.deadline:
        expired.add id
    for id in expired:
      var call: Call
      discard link.calls.pop(id, call)
      link.events.add AideEvent(kind: AideRefusal, id: id, name: call.name,
        error: refusal("timeout", "The cogent did not answer in time"))
  elif not link.signedOut and now >= link.retryAt:
    link.start()

proc take*(link: AideLink): seq[AideEvent] =
  ## Everything that arrived since the last call, oldest first.
  result = move link.events
  link.events = @[]

proc call*(link: AideLink, name: string, params: JsonNode,
    id = ""): string =
  ## Makes one request and returns its id; the answer arrives as an
  ## `AideResult` or `AideRefusal` event under that id.
  ##
  ## State-changing requests are idempotent by id: pass the same `id` again
  ## after a `closed` or `timeout` refusal to learn what became of the first.
  ## A request over the relay's message limit is refused here as `too_large`,
  ## because the relay would close the connection on it.
  result = if id.len > 0: id else: newRequestId()
  let frame = $(%*{"jsonrpc": "2.0", "id": result, "method": name,
    "params": params})
  if not link.bound:
    link.events.add AideEvent(kind: AideRefusal, id: result, name: name,
      error: refusal("closed", "Not connected to the cogent"))
  elif frame.len > link.maxMessageBytes:
    link.events.add AideEvent(kind: AideRefusal, id: result, name: name,
      error: refusal("too_large", "That is too large to send to the cogent"))
  else:
    link.calls[result] = Call(name: name, deadline: clock() + CallTimeout)
    link.socket.send(frame)

proc reply*(link: AideLink, id: string, answer: JsonNode) =
  ## Answers an `AideRequest`.
  if link.bound:
    link.socket.send($(%*{"jsonrpc": "2.0", "id": id, "result": answer}))

proc refuse*(link: AideLink, id, kind, message: string) =
  ## Refuses an `AideRequest`: `unsupported` for one this frontend does not
  ## take, `forbidden` when the player declines, and so on.
  if link.bound:
    link.socket.send($(%*{"jsonrpc": "2.0", "id": id, "error": {
      "code": -32000, "message": message, "data": {"code": kind}}}))

proc reject*(link: AideLink, id, message: string) =
  ## Answers an `AideRequest` whose params this frontend cannot use, such as
  ## a policy that does not compile, with why. The contract's refusal kinds
  ## say that a request is not taken; this says that this one is wrong.
  if link.bound:
    link.socket.send($(%*{"jsonrpc": "2.0", "id": id, "error": {
      "code": -32602, "message": message}}))

proc sessionOpen*(link: AideLink, openId: string, scope: AideScope,
    clientId, clientKind: string): string =
  ## Opens a session, or returns the one `openId` opened before: the request
  ## id is the session's identity across restarts.
  link.call("session.open", %*{"scope": scope.toJson,
    "client": {"id": clientId, "kind": clientKind}}, openId)

proc chatSend*(link: AideLink, sessionId, text: string,
    context = newJObject(), id = ""): string =
  ## Sends one user message. Its result means AIDE took responsibility for
  ## it, not that the cogent has replied.
  link.call("chat.send", %*{"session_id": sessionId,
    "messages": [{"role": "user", "content": text}], "context": context}, id)

proc chatHistory*(link: AideLink, sessionId: string, limit: int,
    afterSequence = -1): string =
  ## The session's records after `afterSequence`, oldest first; without one,
  ## the newest page, newest first.
  let params = %*{"session_id": sessionId, "limit": limit}
  if afterSequence >= 0:
    params["after_sequence"] = %afterSequence
  link.call("chat.history", params)

proc chatEvents*(link: AideLink, sessionId, requestId: string,
    attempt = 0, seq = 0): string =
  ## One request's progress events after the cursor.
  link.call("chat.events", %*{"session_id": sessionId,
    "request_id": requestId, "after": {"attempt": attempt, "seq": seq}})

proc chatCancel*(link: AideLink, sessionId, requestId: string): string =
  link.call("chat.cancel", %*{"session_id": sessionId,
    "request_id": requestId})

proc stateGet*(link: AideLink, resource, id: string): string =
  link.call("state.get", %*{"resource": resource, "id": id})

proc stateList*(link: AideLink, resource: string, scope: AideScope): string =
  link.call("state.list", %*{"resource": resource, "scope": scope.toJson})

proc taskCancel*(link: AideLink, taskId: string): string =
  link.call("task.cancel", %*{"task_id": taskId})

proc approve*(link: AideLink, sessionId, pendingId: string,
    allow: bool): string =
  ## Answers a pending approval.
  link.call("input.respond", %*{"session_id": sessionId,
    "request_id": pendingId, "response": {"kind": "approval",
      "choice": (if allow: "once" else: "deny")}})

proc clarificationResponse*(link: AideLink, questionId, answer: string,
    scope: JsonNode): string =
  ## Answers a `clarification.request` taken earlier. `scope` is the
  ## question's own, as its params gave it.
  link.call("clarification.response", %*{"request_id": questionId,
    "answer": answer, "scope": scope})

proc surfaceEvent*(link: AideLink, scope: AideScope, data: JsonNode,
    id = ""): string =
  ## Reports a change in the frontend's own state.
  link.call("surface.event", %*{"scope": scope.toJson, "data": data}, id)

proc registerClientGuide*(link: AideLink, guide: string): string =
  ## Tells the cogent what this frontend is and what it does with messages.
  ## It holds while the workspace's backend stays bound: register it on
  ## every `AideBound` and whenever `aide.presence` reports it present.
  link.call("surface.event", %*{"data": {"kind": "client_guide",
    "guide": guide}})
