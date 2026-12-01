## The credential and the workspace against a scripted platform API: which
## requests are made, with what credential and body, and what each answer
## becomes. The fixture is a local HTTP server, not Softmax.

import std/[asyncdispatch, asyncnet, json, monotimes, nativesockets, options,
  os, strutils, tables, times]
import softmax_aide
import softmax_aide/transports

const Token = "test-credential"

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
    "58bda2da-38b3-4d5e-9f3a-0c1d2e3f4a5b/aide/1.0.0/frontend"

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

block lookingUpStartsNothing:
  let none = startPlatform({Lookup: (200, "null")})
  doAssert waitFor(currentWorkspace(none.server, Token)).isNone
  let stopped = startPlatform({Lookup: (200, record("stopped"))}, chunked = true)
  let found = waitFor(currentWorkspace(stopped.server, Token)).get
  doAssert found == Workspace(id: "58bda2da-38b3-4d5e-9f3a-0c1d2e3f4a5b",
    playerId: "ply_1", status: "stopped") and found.stopped
  doAssert stopped.calls == @[Lookup]
  doAssert stopped.seen[0].authorization == "Bearer " & Token

block refusalsAreTold:
  for status in [401, 403]:
    let platform = startPlatform({Lookup: (status, "{}")})
    doAssertRaises(SignedOutError):
      discard waitFor currentWorkspace(platform.server, Token)
  let disabled = startPlatform({Lookup: (409,
    $(%*{"detail": "This player is disabled"}))})
  try:
    discard waitFor currentWorkspace(disabled.server, Token)
    doAssert false
  except WorkspaceError as error:
    doAssert "409" in error.msg and "This player is disabled" in error.msg
  # An id that would change the request path is never used.
  let hostile = startPlatform({Lookup: (200, record("stopped",
    "ply_1/../../admin"))})
  doAssertRaises(WorkspaceError):
    discard waitFor currentWorkspace(hostile.server, Token)

block resuming:
  let platform = startPlatform({Resume: (200, record("provisioning"))})
  let resumed = waitFor resumeWorkspace(platform.server, Token,
    Workspace(id: "w", playerId: "ply_1", status: "suspended"))
  doAssert resumed.status == "provisioning" and not resumed.stopped
  doAssert platform.seen[0] == Seen(call: Resume,
    authorization: "Bearer " & Token, body: $(%*{"desired_state": "running"}))

proc settle(link: AideLink, done: proc(): bool) =
  let deadline = getMonoTime() + initDuration(seconds = 10)
  while not done():
    doAssert getMonoTime() < deadline, "the link says: " & link.status
    link.pump()
    sleep(1)

block aLinkFindsAndWakesTheWorkspaceItself:
  # The script has no relay, so the upgrade is refused: what matters here is
  # the order of the requests and what the upgrade carries.
  let platform = startPlatform({Lookup: (200, record("suspended")),
    Resume: (200, record("provisioning"))})
  let link = openAide(Token, platform.server)
  link.settle(proc(): bool = platform.seen.len == 3)
  doAssert platform.calls == @[Lookup, Resume, Frontend]
  doAssert platform.seen[2].authorization == "Bearer " & Token
  doAssert platform.seen[2].protocol == "aide.1.0.0"
  link.settle(proc(): bool = "HTTP 501" in link.status)
  doAssert not link.bound and not link.signedOut
  link.close()

block aLinkStopsWhenSoftmaxRefusesTheCredential:
  let platform = startPlatform({Lookup: (401, "{}")})
  let link = openAide(Token, platform.server)
  link.settle(proc(): bool = link.signedOut)
  doAssert link.status == "Not signed in to Softmax. Run `softmax login`."
  for _ in 0 ..< 1500:
    link.pump()
    sleep(1)
  doAssert platform.calls == @[Lookup], "a refused credential is not retried"
  # The relay refusing it at the upgrade is the same.
  let relay = startPlatform({Lookup: (200, record("ready")),
    Frontend: (401, "{}")})
  let refused = openAide(Token, relay.server)
  refused.settle(proc(): bool = refused.signedOut)
  doAssert relay.calls == @[Lookup, Frontend]
  # Without a credential nothing is asked at all.
  let silent = startPlatform({Lookup: (200, record("ready"))})
  let unsigned = openAide("", silent.server)
  for _ in 0 ..< 50:
    unsigned.pump()
  doAssert unsigned.signedOut and silent.seen.len == 0

block anAccountWithoutACogentIsTold:
  let platform = startPlatform({Lookup: (200, "null")})
  let link = openAide(Token, platform.server)
  link.settle(proc(): bool = "no cogent yet" in link.status)
  doAssert not link.signedOut
  link.close()

block headersCannotBeSplit:
  doAssertRaises(TransportError):
    discard waitFor httpRequest("GET", "http://127.0.0.1:1/",
      @[("Authorization", "Bearer x\r\nHost: elsewhere")])

echo "PASS workspaces: saved credential, lookup, refusals, resume, the link's own lookup"
