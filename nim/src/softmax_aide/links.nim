## The frontend side of AIDE 1.0.0 for a program with a frame loop: open a
## link, call `pump` every frame, and take what arrived from `events`.
##
## Nothing here blocks and nothing calls back. A link finds the account's
## workspace, wakes it when it is stopped, binds a WebSocket to its relay and
## opens another after every loss. AIDE does not replay what a closed
## connection missed, so read state again on each `AideBound`.

import std/[asyncdispatch, json, monotimes, options, strutils, sysrand, tables]
import transports, workspaces

const
  Subprotocol = "aide.1.0.0"
  # The relay expires a request after 30 seconds; a little longer here so
  # its own answer wins when both would fire.
  CallTimeout = 35.0
  # A socket can die without a close ever arriving. Pinging finds that out.
  PingEvery = 20.0
  DeadAfter = 60.0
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
    socket: WebSocket
    events*: seq[AideEvent] ## What arrived, oldest first. Take with `take`.
    status*: string         ## Where the link is, in words for the player.
    bound*: bool            ## Calls can be made.
    signedOut*: bool        ## Softmax refused the credential. No retry.
    closed, opening: bool
    attempt, heard, maxMessageBytes: int
    calls: Table[string, Call]
    retryAt, delay, openingAt, heardAt, pingAt: float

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

proc drop(link: AideLink, why: string) =
  ## Ends the current attempt and schedules the next.
  inc link.attempt
  link.opening = false
  if link.socket != nil:
    link.socket.close()
    link.socket = nil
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

proc run(link: AideLink, attempt: int) {.async.} =
  ## One connection, from finding the workspace to the socket's end. A newer
  ## attempt, or `close`, makes this one stop without touching the link.
  template current(): bool = link.attempt == attempt and not link.closed
  var why = ""
  try:
    if link.workspaceId.len == 0:
      link.status = "Finding your cogent..."
      let found = await currentWorkspace(link.server, link.token)
      if not current: return
      if found.isNone:
        raise newException(WorkspaceError,
          "This Softmax account has no cogent yet. Start one at softmax.com.")
      var workspace = found.get
      if workspace.stopped:
        link.status = "Waking your cogent..."
        workspace = await resumeWorkspace(link.server, link.token, workspace)
        if not current: return
      link.workspaceId = workspace.id
      link.foundWorkspace = true
    link.status = "Connecting to your cogent..."
    # http becomes ws and https becomes wss.
    let url = "ws" & link.server[4 .. ^1] &
      "/observatory/v2/workspaces/" & segment(link.workspaceId) &
      "/aide/1.0.0/frontend"
    let socket = await openWebSocket(url, @[Subprotocol],
      @[("Authorization", "Bearer " & link.token)])
    if not current:
      socket.close()
      return
    link.socket = socket
    # The relay's first frame binds the connection; nothing is sent before it.
    let binding = parseJson(await socket.receive()){"binding"}
    if not current: return
    if binding == nil:
      raise newException(TransportError,
        "The workspace relay did not bind the connection")
    link.maxMessageBytes =
      binding{"max_message_bytes"}.getInt(DefaultMaxMessageBytes)
    link.opening = false
    link.bound = true
    link.delay = FirstRetry
    link.heard = socket.heard
    link.heardAt = clock()
    link.pingAt = link.heardAt + PingEvery
    link.status = "Connected to your cogent."
    link.events.add AideEvent(kind: AideBound)
    while true:
      let text = await socket.receive()
      if not current: return
      link.route(text)
  except SignedOutError:
    if current:
      link.signedOut = true
    why = "Not signed in to Softmax. Run `softmax login`."
  except HttpStatusError as error:
    if current and error.status in [401, 403]:
      link.signedOut = true
      why = "Not signed in to Softmax. Run `softmax login`."
    else:
      why = error.msg
  except CatchableError as error:
    why = error.msg
  if current:
    link.drop(why)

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
  if token.len == 0:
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
  if link.socket != nil:
    link.socket.close()
    link.socket = nil

proc pump*(link: AideLink) =
  ## Moves the link along. Call it every frame; it never waits.
  if link == nil or link.closed:
    return
  if hasPendingOperations():
    poll(0)
  let now = clock()
  if link.opening:
    if now - link.openingAt > OpeningTimeout:
      link.drop("Connecting to your cogent timed out.")
  elif link.bound:
    if link.socket.heard != link.heard:
      link.heard = link.socket.heard
      link.heardAt = now
    if now - link.heardAt > DeadAfter:
      link.drop("Your cogent's workspace stopped answering.")
      return
    if now >= link.pingAt:
      link.socket.ping()
      link.pingAt = now + PingEvery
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
    link.opening = true
    link.openingAt = now
    asyncCheck link.run(link.attempt)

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
