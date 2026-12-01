## The client against the scripted relay the TypeScript and Rust SDKs' tests
## use (`tests/system/relay-peer.mjs`). The peer fetches the contract
## softmax.com publishes when it starts, validates every frame it is sent
## against it and exits on one outside it.
##
## Needs Node 24, `npm ci` at the repository root, and the network (or
## `AIDE_CONTRACT` naming a contract file).

import std/[json, monotimes, os, osproc, streams, strutils, times]
import softmax_aide

const
  Token = "test-credential"
  Workspace = "58bda2da-38b3-4d5e-9f3a-0c1d2e3f4a5b"
  Session = "example-session"
  Root = currentSourcePath().parentDir.parentDir.parentDir

proc line(peer: Process): JsonNode =
  ## The relay's next line. It prints its reason and exits on a frame outside
  ## the contract or the script.
  let text = peer.outputStream.readLine()
  try:
    parseJson(text)
  except CatchableError:
    quit("The scripted relay exited:\n" & text & "\n" &
      peer.outputStream.readAll())

proc next(link: AideLink): AideEvent =
  ## The next event, pumping until one arrives.
  let deadline = getMonoTime() + initDuration(seconds = 10)
  while link.events.len == 0:
    doAssert getMonoTime() < deadline,
      "nothing arrived for 10 seconds; the link says: " & link.status
    link.pump()
    sleep(1)
  result = link.events[0]
  link.events.delete(0)

proc expect(link: AideLink, kind: AideEventKind, name = ""): AideEvent =
  result = link.next()
  doAssert result.kind == kind and (name.len == 0 or result.name == name),
    "expected " & $kind & " " & name & ", got " & $result.kind & " " &
      result.name & " " & result.error.kind & " " & result.error.message

proc answer(link: AideLink, id: string): JsonNode =
  ## The result of the call `id`.
  let event = link.expect(AideResult)
  doAssert event.id == id
  event.data

proc binds(link: AideLink) =
  ## A fresh binding: the backend is announced, and the relay asks for a
  ## browser snapshot, which this client does not offer.
  discard link.expect(AideBound)
  doAssert link.expect(AideNotification, "aide.presence").data ==
    %*{"present": true}
  link.refuse(link.expect(AideRequest, "browser.snapshot").id, "unsupported",
    "This client doesn't support browser.snapshot.")

# This client can send no request header, so the relay must take its
# credential from its first frame, as the platform does.
putEnv("RELAY_PEER_REQUIRES_AUTH", "1")
doAssert dirExists(Root / "node_modules" / "ws"),
  "The scripted relay needs its packages: run `npm ci` in " & Root
let peer = startProcess("node", args = [Root / "tests/system/relay-peer.mjs"],
  options = {poUsePath, poStdErrToStdOut})
let
  port = peer.line()["port"].getInt
  scope = AideScope(coworld: "example-coworld", league: "example-league")

# The relay refuses the first handshake. The link tries again by itself.
let link = openAide(Token, "http://127.0.0.1:" & $port & "/api", Workspace)
doAssert not link.bound
link.binds()
doAssert link.bound and link.status == "Connected to your cogent."

# The relay commits the send and closes before answering: the outcome is
# unknown, and the link says the connection ended, then binds another.
let sendId = newRequestId()
doAssert link.chatSend(Session, "Hello", id = sendId) == sendId
let lost = link.expect(AideRefusal, "chat.send")
doAssert lost.id == sendId and lost.error.kind == "closed"
discard link.expect(AideLost)
doAssert not link.bound

# On the next binding the relay asks a question and offers a policy.
link.binds()
let question = link.expect(AideRequest, "clarification.request")
doAssert question.data == %*{"prompt": "Which league?", "scope": scope.toJson}
link.reply(question.id, %*{"accepted": true})
let policy = link.expect(AideRequest, "policy.create")
doAssert policy.data["name"].getStr == "collector"
link.refuse(policy.id, "forbidden", "Declined")
# This client holds no policies: it has none to update or to list. A policy
# it could not use at all is rejected with the reason.
let update = link.expect(AideRequest, "policy.update")
doAssert update.data["blob"]["text"].getStr == "pass again"
link.reject(update.id, "line 1: PASS is not a statement")
let listing = link.expect(AideRequest, "policy.list")
doAssert listing.data == %*{"scope": scope.toJson}
link.reply(listing.id, %*{"items": []})

# The same id again recovers the receipt of the send whose answer was lost.
discard link.chatSend(Session, "Hello", id = sendId)
doAssert link.answer(sendId) == %*{"accepted": true, "session_id": Session,
  "request_id": sendId}
# The cogent's reply follows as notifications.
let said = link.expect(AideNotification, "chat.message").data
doAssert said["request_id"].getStr == sendId and
  said["message"] == %*{"role": "assistant", "content": "Hello back."}
doAssert link.expect(AideNotification, "chat.finished").data ==
  %*{"session_id": Session, "request_id": sendId, "status": "completed"}
doAssert link.answer(link.clarificationResponse(question.id,
  "The autumn league.", question.data["scope"])) == %*{"applied": true}
doAssert link.answer(link.registerClientGuide("What this client is.")) ==
  %*{"data": {"registered": true}}

# A starting workspace refuses with how long to wait. The backend's return
# releases the wait, and the same id is answered.
let
  eventId = newRequestId()
  opened = %*{"kind": "panel.opened"}
discard link.surfaceEvent(scope, opened, eventId)
let starting = link.expect(AideRefusal, "surface.event")
doAssert starting.error.kind == "starting" and
  starting.error.retryAfterMs == 2000
doAssert link.expect(AideNotification, "aide.presence").data ==
  %*{"present": false}
doAssert link.expect(AideNotification, "aide.presence").data ==
  %*{"present": true}
discard link.surfaceEvent(scope, opened, eventId)
doAssert link.answer(eventId) == %*{"data": {"seen": "panel.opened"}}
doAssert link.answer(link.surfaceEvent(scope, %*{"kind": "panel.closed"})) ==
  %*{"data": {"seen": "panel.closed"}}

# Records from a newer relay keep the fields this client doesn't know.
for resource in ["tasks", "goals"]:
  let page = link.answer(link.stateList(resource, scope))
  doAssert page["resource"].getStr == resource
  let item = page["items"][0]
  doAssert item["future_data"] == %*{"notes": ["unchanged"]}
  let changed = link.expect(AideNotification, "state.changed").data
  doAssert changed["change"].getStr == "upsert" and changed["item"] == item

# The remaining requests, each validated by the relay as it arrives.
let session = link.answer(link.sessionOpen(newRequestId(), scope,
  "native-test", "native"))["session"]
doAssert session["id"].getStr == Session and session["scope"] == scope.toJson
doAssert link.answer(link.stateGet("sessions", Session))["item"] == session
# The newest page comes newest first; reading forward, oldest first.
let newest = link.answer(link.chatHistory(Session, 50))["items"]
doAssert newest.len == 2 and newest[0] == said and
  newest[1]["message"]["role"].getStr == "user"
doAssert link.answer(link.chatHistory(Session, 50, afterSequence = 1))[
  "items"] == %*[said]
doAssert link.answer(link.chatHistory(Session, 50, afterSequence = 2))[
  "items"].len == 0
let progress = link.answer(link.chatEvents(Session, sendId))
doAssert progress["done"].getBool and
  progress["next"] == %*{"attempt": 0, "seq": 0}
doAssert link.answer(link.taskCancel("urgent")) == %*{"requested": true}
let pendingId = newRequestId()
for allow in [true, false]:
  doAssert link.answer(link.approve(Session, pendingId, allow)) ==
    %*{"applied": true}

# A refusal keeps its kind.
discard link.chatCancel(Session, sendId)
doAssert link.expect(AideRefusal, "chat.cancel").error.kind == "paused"

# A frame over the binding's limit is refused here: the relay would close
# the connection on it. The connection is still good afterwards.
discard link.chatSend(Session, "x".repeat(1024 * 1024))
doAssert link.expect(AideRefusal, "chat.send").error.kind == "too_large"
doAssert link.answer(link.taskCancel("urgent")) == %*{"requested": true}

# A closed link makes no more calls and reports nothing more.
link.close()
link.pump()
doAssert link.events.len == 0 and not link.bound

peer.inputStream.close()
let report = peer.line()
doAssert peer.waitForExit() == 0
doAssert report["handshakes"].getInt == 3
doAssert report["bindings"].getInt == 2
doAssert report["effects"].getInt == 1, "one send, committed once"
doAssert report["requests"].len == 2 and
  report["requests"][0] == report["requests"][1],
  "the repeat is the same request"
doAssert report["wakeAttempts"][0] == report["wakeAttempts"][1],
  "the repeat is the same request"
doAssert report["answered"] == %*{"snapshot": true, "question": true,
  "policy": true, "policyUpdate": true, "policyList": true}
doAssert report["policyAnswers"] == %*{
  "policy.create": {"error": {"code": -32000, "message": "Declined",
    "data": {"code": "forbidden"}}},
  "policy.update": {"error": {"code": -32602,
    "message": "line 1: PASS is not a statement"}},
  "policy.list": {"result": {"items": []}}}
for connection in report["connections"]:
  doAssert connection["path"].getStr ==
    "/api/observatory/v2/workspaces/" & Workspace & "/aide/1.0.0/frontend"
  doAssert connection["authorization"].getStr == "Bearer " & Token
  doAssert connection["credential"].getStr == "message"
  doAssert connection["subprotocol"].kind == JNull, "a plain WebSocket"
echo "PASS relay peer: bind, refused handshake, lost answer, requests of the frontend, starting workspace, every helper"
