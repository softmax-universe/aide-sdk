## The credential and the workspace against a scripted platform API: which
## requests are made, with what credential and body, and what each answer
## becomes. The fixture is a local HTTP server, not Softmax.

import std/[asyncdispatch, asyncnet, json, monotimes, nativesockets, options,
  strutils, tables, times]
import softmax_aide
when defined(macosx) or defined(linux):
  from windy import startHttpRequest, `onError=`, pollHttp
from test_app import pumpTestLink

const
  Token = "test-credential"
  App = AideApp(id: "aide_test_app")

proc open(server: string, token = Token, workspaceId = ""): AideLink =
  openAide(App, credential = proc(): string = token, server = server,
    workspaceId = workspaceId)

type
  Seen = object
    call, authorization, protocol, body: string
  Platform = ref object
    server: string
    routes: Table[string, (int, string)]
    seen: seq[Seen]
    chunked: bool

proc serve(platform: Platform, client: AsyncSocket) {.async.} =
  ## One exchange per connection, answered from the script or with 501.
  var
    seen: Seen
    length = 0
  let first = (await client.recvLine()).splitWhitespace()
  seen.call = first[0] & " " & first[1]
  while true:
    let line = await client.recvLine()
    if line == "\r\n" or line.len == 0:
      break
    let parts = line.split(": ", 1)
    case parts[0].toLowerAscii()
    of "authorization": seen.authorization = parts[1]
    of "sec-websocket-protocol": seen.protocol = parts[1]
    of "content-length": length = parseInt(parts[1])
    else: discard
  if length > 0:
    seen.body = await client.recv(length)
  platform.seen.add seen
  let (status, body) = platform.routes.getOrDefault(seen.call,
    (501, $(%*{"detail": "The script has no answer to " & seen.call})))
  var reply = "HTTP/1.1 " & $status & " Scripted\r\nConnection: close\r\n"
  if platform.chunked:
    # In pieces, with a chunk extension, as a proxy may send it.
    let cut = body.len div 2
    reply.add "Transfer-Encoding: chunked\r\n\r\n" &
      toHex(cut).strip(trailing = false, chars = {'0'}) & ";piece=1\r\n" &
      body[0 ..< cut] & "\r\n" & toHex(body.len - cut).strip(
        trailing = false, chars = {'0'}) & "\r\n" & body[cut .. ^1] &
      "\r\n0\r\n\r\n"
  else:
    reply.add "Content-Length: " & $body.len & "\r\n\r\n" & body
  await client.send(reply)
  client.close()

proc accept(platform: Platform, listener: AsyncSocket) {.async.} =
  while true:
    asyncCheck platform.serve(await listener.accept())

proc startPlatform(routes: openArray[(string, (int, string))],
    chunked = false): Platform =
  let listener = newAsyncSocket()
  listener.setSockOpt(OptReuseAddr, true)
  listener.bindAddr(Port(0), "127.0.0.1")
  listener.listen()
  result = Platform(routes: routes.toTable, chunked: chunked,
    server: "http://127.0.0.1:" & $listener.getLocalAddr()[1].int & "/api")
  asyncCheck result.accept(listener)

proc calls(platform: Platform): seq[string] =
  for seen in platform.seen:
    result.add seen.call

proc record(status: string, player = "ply_1"): string =
  ## A workspace as the platform sends it, with fields this client ignores.
  $(%*{"provisioning_id": "58bda2da-38b3-4d5e-9f3a-0c1d2e3f4a5b",
    "player_id": player, "status": status, "backend": "hosted",
    "connected": status == "ready", "can_stop": true, "detail": ""})

const
  Lookup = "GET /api/observatory/v2/hermes"
  Resume = "PUT /api/observatory/v2/cogents/ply_1/hermes/lifecycle"
  Frontend = "GET /api/observatory/v2/workspaces/" &
    "58bda2da-38b3-4d5e-9f3a-0c1d2e3f4a5b/aide/2/frontend"

block savedCredentials:
  # The `softmax` command writes one account credential per server.
  let saved = """
player_sessions:
  https://softmax.com/api:
    active: ply_1
    cache:
      ply_1:
        token: a-player-session
tokens:
  http://localhost:3102/api: local-credential
  'https://softmax.com/api': "the-credential"
"""
  doAssert savedCredential(saved, "https://softmax.com/api") == "the-credential"
  doAssert savedCredential(saved, "http://localhost:3102/api") ==
    "local-credential"
  doAssert savedCredential(saved, "https://other.example/api") == ""
  doAssert savedCredential("", "https://softmax.com/api") == ""

block readingAWorkspace:
  doAssert workspaceOf(200, "null").isNone
  let found = workspaceOf(200, record("stopped")).get
  doAssert found == Workspace(id: "58bda2da-38b3-4d5e-9f3a-0c1d2e3f4a5b",
    playerId: "ply_1", status: "stopped") and found.stopped
  doAssert not workspaceOf(200, record("ready")).get.stopped
  doAssert resumeUrl("https://softmax.example/api", found) ==
    "https://softmax.example/api/observatory/v2/cogents/ply_1/hermes/lifecycle"
  # The socket opens on the server it was given, Softmax itself included.
  doAssert socketUrl(DefaultServer, found.id) ==
    "wss://softmax.com/api/observatory/v2/workspaces/" & found.id &
      "/aide/2/frontend"
  doAssert socketUrl("http://127.0.0.1:8787/api", found.id) ==
    "ws://127.0.0.1:8787/api/observatory/v2/workspaces/" & found.id &
      "/aide/2/frontend"
  doAssert socketUrl("https://softmax.example/api", found.id) ==
    "wss://softmax.example/api/observatory/v2/workspaces/" & found.id &
      "/aide/2/frontend"
  # A relay's own address, such as a local stand-in's, is used as it is.
  doAssert socketUrl("ws://127.0.0.1:8787", "ws_local") ==
    "ws://127.0.0.1:8787/v2/workspaces/ws_local/aide/2/frontend"
  for status in [401, 403]:
    doAssertRaises(SignedOutError):
      discard workspaceOf(status, "{}")
  try:
    discard workspaceOf(409, $(%*{"detail": "This player is disabled"}))
    doAssert false
  except WorkspaceError as error:
    doAssert "409" in error.msg and "This player is disabled" in error.msg
  # An id that would change a request path is never used.
  doAssertRaises(WorkspaceError):
    discard workspaceOf(200, record("stopped", "ply_1/../../admin"))

proc settle(link: AideLink, done: proc(): bool) =
  ## Pumps the link, and the scripted platform on its own dispatcher.
  let deadline = getMonoTime() + initDuration(seconds = 10)
  while not done():
    doAssert getMonoTime() < deadline, "the link says: " & link.status
    link.pumpTestLink()
    if hasPendingOperations():
      poll(1)

block aLinkFindsAndWakesTheWorkspaceItself:
  # The script has no relay, so the upgrade is refused: what matters here is
  # the order of the requests and that the upgrade carries no credential.
  let platform = startPlatform({Lookup: (200, record("suspended")),
    Resume: (200, record("provisioning"))}, chunked = true)
  let link = open(platform.server)
  link.settle(proc(): bool = platform.seen.len == 3)
  doAssert platform.calls == @[Lookup, Resume, Frontend]
  doAssert platform.seen[0].authorization == "Bearer " & Token
  doAssert platform.seen[1].authorization == "Bearer " & Token
  doAssert platform.seen[1].body == $(%*{"desired_state": "running"})
  # The upgrade names the protocol and carries no credential: that follows
  # in the socket's first frame.
  doAssert platform.seen[2].authorization == ""
  doAssert platform.seen[2].protocol == "aide.2"
  link.settle(proc(): bool = not link.status.startsWith("Connecting"))
  doAssert link.connection == AideConnection(socket: AideConnecting)
  link.close()
  doAssert link.connection.socket == AideClosed

block aRunningWorkspaceIsNotResumed:
  let platform = startPlatform({Lookup: (200, record("ready"))})
  let link = open(platform.server)
  link.settle(proc(): bool = platform.seen.len == 2)
  doAssert platform.calls == @[Lookup, Frontend]
  link.close()

block aNamedWorkspaceIsNotLookedUp:
  # A server and a workspace id are all a link needs: nothing is asked of
  # the platform, and the socket is the first request made.
  let platform = startPlatform({Lookup: (200, record("ready"))})
  let link = open(platform.server,
    workspaceId = "58bda2da-38b3-4d5e-9f3a-0c1d2e3f4a5b")
  link.settle(proc(): bool = platform.seen.len == 1)
  doAssert platform.calls == @[Frontend]
  doAssert platform.seen[0].authorization == "" and
    platform.seen[0].protocol == "aide.2"
  link.close()
  # A relay's own address has no platform behind it, so it needs the id.
  doAssertRaises(ValueError):
    discard open("ws://127.0.0.1:8787")
  doAssertRaises(ValueError):
    discard open("127.0.0.1:8787")

block aRefusedCredentialIsNotSentAgain:
  let platform = startPlatform({Lookup: (401, "{}")})
  var token = Token
  let link = openAide(App, credential = proc(): string = token,
    server = platform.server, workspaceId = "")
  link.settle(proc(): bool = link.connection.error.kind == "unauthorized")
  doAssert link.status == "Not signed in to Softmax. Run `softmax login`."
  # The link asks for the credential again before each try, and tries only
  # one Softmax has not refused.
  let patience = getMonoTime() + initDuration(milliseconds = 1500)
  while getMonoTime() < patience:
    link.pumpTestLink()
    if hasPendingOperations():
      poll(1)
  doAssert platform.calls == @[Lookup], "a refused credential is not retried"
  token = "another-credential"
  link.settle(proc(): bool = platform.seen.len == 2)
  doAssert platform.seen[1].authorization == "Bearer another-credential"
  link.close()
  # Without a credential nothing is asked at all.
  let silent = startPlatform({Lookup: (200, record("ready"))})
  let unsigned = open(silent.server, token = "")
  for _ in 0 ..< 50:
    unsigned.pumpTestLink()
    if hasPendingOperations():
      poll(1)
  doAssert unsigned.connection.error.kind == "unauthorized" and
    silent.seen.len == 0

block anAccountWithoutACogentIsTold:
  let platform = startPlatform({Lookup: (200, "null")})
  let link = open(platform.server)
  link.settle(proc(): bool = "no cogent yet" in link.status)
  doAssert link.connection.error.kind == ""
  link.close()

block aCredentialThatCouldNotBeAHeaderIsNotSent:
  let platform = startPlatform({Lookup: (200, record("ready"))})
  let link = open(platform.server, token = "x\r\nHost: elsewhere")
  for _ in 0 ..< 50:
    link.pumpTestLink()
    if hasPendingOperations():
      poll(1)
  doAssert link.connection.error.kind == "unauthorized" and
    platform.seen.len == 0

when defined(macosx) or defined(linux):
  block onlyTheHostPollsWindy:
    # An expired HTTP request has a callback ready on Windy's next poll.
    let listener = newAsyncSocket()
    listener.bindAddr(Port(0), "127.0.0.1")
    listener.listen()
    let
      url = "http://127.0.0.1:" & $listener.getLocalAddr()[1].int
      request = windy.startHttpRequest(url, deadline = 1.0)
      link = open(url, token = "")
    var called = false
    request.onError = proc(message: string) = called = true
    link.processPending()
    doAssert not called, "processing one AIDE link polled the host's network"
    windy.pollHttp()
    doAssert called, "the host's poll must dispatch the expired request"
    link.close()
    listener.close()

echo "PASS workspaces: saved credential, reading a workspace, the link's lookup, resume and refusals, a named workspace"
