## The client against the test peer every AIDE 2 client's tests use
## (`tests/system/cogent-peer.mjs`): the relay and the cogent in one Node
## process. The peer runs its default script against the conventional test
## app, written with this client in `test_app.nim`, and reports each step.
##
## Needs Node 24 and `npm ci` at the repository root. It needs no network.

import std/[json, monotimes, os, osproc, posix, streams, strutils, times]
import softmax_aide
import test_app

const Root = currentSourcePath().parentDir.parentDir.parentDir

proc line(peer: Process): JsonNode =
  ## The peer's next line.
  let text = peer.outputStream.readLine()
  try:
    parseJson(text)
  except CatchableError:
    quit("The test peer exited:\n" & text & "\n" & peer.outputStream.readAll())

proc wrote(peer: Process): bool =
  ## Whether the peer has printed something, without waiting for it.
  var waiting = TPollfd(fd: cint(peer.outputHandle), events: POLLIN)
  poll(addr waiting, 1, 0) > 0

doAssert dirExists(Root / "node_modules" / "ws"),
  "The test peer needs its packages: run `npm ci` in " & Root
let
  peer = startProcess("node", args = [Root / "tests/system/cogent-peer.mjs"],
    options = {poUsePath, poStdErrToStdOut})
  port = peer.line()["port"].getInt
  # The relay's own address: the socket opens on the path PROTOCOL.md gives.
  app = startTestApp("ws://127.0.0.1:" & $port)
  deadline = getMonoTime() + initDuration(seconds = 180)
var
  failures: seq[AideEvent]
  statuses: seq[string]

# The script drives the app through its actuators. It prints one line when
# it has ended, whether it passed or not.
while not peer.wrote:
  doAssert getMonoTime() < deadline,
    "the script did not end; the link says: " & app.link.status
  for event in app.pump():
    if event.kind in {AideSendFailed, AideFault}:
      failures.add event
    elif event.kind == AideConnectionChanged and
        app.link.status notin statuses:
      statuses.add app.link.status
  sleep(1)
doAssert peer.line(){"done"}.getBool
let
  connection = app.link.connection
  messages = app.link.messages
  pending = app.link.pending
app.link.close()
doAssert app.link.connection.socket == AideClosed

peer.inputStream.close()
let report = peer.line()
discard peer.waitForExit()
for step in report["steps"]:
  if not step["ok"].getBool:
    echo "FAIL ", step["name"].getStr, ": ", step["error"].getStr
    if step["name"].getStr == "auth_refused" and
        "1006" in step["error"].getStr:
      echo "  The relay closed the socket with 1008 and windy hung up ",
        "without answering the close frame, so the peer saw the socket ",
        "lost. This step needs a windy that completes the closing handshake."
doAssert report["ok"].getBool, "the default script did not pass"
doAssert report["steps"].len == 28

# The app's chat is the cogent's thread, each message once.
doAssert messages.len == report["thread"]["messages"].len
for index, message in messages:
  let theirs = report["thread"]["messages"][index]
  doAssert message.seq == theirs["seq"].getInt and
    message.role == theirs["role"].getStr and
    message.text == theirs["text"].getStr and
    message.asks == theirs{"asks"}.getBool and message.at == theirs["at"].getStr
# Three messages were sent, each taken once, and none was given up on.
doAssert report["effects"].getInt == 3 and pending.len == 0
doAssert failures.len == 0, $failures
doAssert connection.socket == AideBound and connection.present and
  connection.ready and connection.workspace == "" and
  connection.error.kind == ""
# The credential went in the first frame of each socket and nowhere else,
# and the socket opened on the protocol's own path.
doAssert report["handshakes"].getInt == 4 and
  report["refusedHandshakes"].getInt == 1
for index, connection in report["connections"].getElems:
  doAssert connection["path"].getStr == "/v2/workspaces/ws_test/aide/2/frontend"
  doAssert connection["token"].getStr ==
    (if index == 0: "wrong-credential" else: "test-credential")
# What the person was shown on the way.
for status in ["Connecting to your cogent...", "Waking your cogent...",
    "Connected to your cogent.", "The connection to your cogent closed."]:
  doAssert status in statuses, status & " was never the status: " & $statuses
echo "PASS cogent peer: all 28 steps of the default script"
