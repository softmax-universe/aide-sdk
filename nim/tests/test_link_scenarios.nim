## What the peer's default script does not reach: a thread with a past, a
## registration that changes, a message sent to a workspace that is starting
## or paused, one too large to send, and a `hello` refused for good.
##
## `link_scenarios.mjs` drives the test peer as a module against the test
## app, with two actuators and a sensor added here so that the script can
## change the registration and read the link's state over the protocol.
##
## Needs Node 24 and `npm ci` at the repository root. It needs no network.

import std/[json, monotimes, os, osproc, posix, streams, tables, times]
import softmax_aide
import test_app

const
  Here = currentSourcePath().parentDir
  Root = Here.parentDir.parentDir

proc line(peer: Process): JsonNode =
  let text = peer.outputStream.readLine()
  try:
    parseJson(text)
  except CatchableError:
    quit("The scenarios exited:\n" & text & "\n" & peer.outputStream.readAll())

proc wrote(peer: Process): bool =
  ## Whether the script has printed something, without waiting for it.
  var waiting = TPollfd(fd: cint(peer.outputHandle), events: POLLIN)
  poll(addr waiting, 1, 0) > 0

doAssert dirExists(Root / "node_modules" / "ws"),
  "The test peer needs its packages: run `npm ci` in " & Root
let
  peer = startProcess("node", args = [Here / "link_scenarios.mjs"],
    options = {poUsePath, poStdErrToStdOut})
  port = peer.line()["port"].getInt
  app = startTestApp("ws://127.0.0.1:" & $port, recent = 2)
  link = app.link
  deadline = getMonoTime() + initDuration(seconds = 120)
var
  extras: Table[string, AideSensor]
  failed = newJArray()

proc add(name: string) =
  extras[name] = link.sensor(name, "A sensor added while the app runs.",
    subscribe = aideState(100, proc(): JsonNode = %*{"name": name}))

discard link.actuator("add_sensors", "Adds sensors to the registration.",
  proc(args: JsonNode): JsonNode =
    for name in args{"names"}.getElems:
      add(name.getStr))
discard link.actuator("remove_sensor", "Takes a sensor added out again.",
  proc(args: JsonNode): JsonNode =
    extras[args{"name"}.getStr].remove())
discard link.sensor("link_seen", "The link as this app has it.",
  pull = aidePull(proc(args: JsonNode): JsonNode =
    let
      connection = link.connection
      chat = link.chat
      pending = newJArray()
    for message in link.pending:
      pending.add %message.text
    proc orNull(text: string): JsonNode =
      if text.len > 0: %text else: newJNull()
    %*{"socket": $connection.socket, "present": connection.present,
      "ready": connection.ready, "workspace": connection.workspace.orNull,
      "error": connection.error.kind.orNull, "status": link.status,
      "chat": {"busy": chat.busy, "error": chat.error.kind.orNull,
        "until": chat.error.data{"until"}.getStr.orNull},
      "pending": pending, "failed": failed}))

while not peer.wrote:
  doAssert getMonoTime() < deadline,
    "the scenarios did not end; the link says: " & link.status
  for event in app.pump():
    if event.kind == AideSendFailed:
      failed.add %*{"text": event.pending.text[0 ..< min(20,
        event.pending.text.len)], "kind": event.error.kind}
    doAssert event.kind != AideFault, event.error.message
  sleep(1)
let report = peer.line()
link.close()
discard peer.waitForExit()
for step in report["steps"]:
  if not step["ok"].getBool:
    echo "FAIL ", step["name"].getStr, ": ", step["error"].getStr
doAssert report["ok"].getBool, "the scenarios did not pass"
echo "PASS link scenarios: ", report["steps"].len, " steps beyond the default script"
