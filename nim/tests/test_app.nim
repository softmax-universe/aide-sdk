## The conventional test app of `tests/system/README.md`, written with this
## client. Every client's test has one like it: it registers what the peer's
## default script expects and does what the cogent asks through its
## actuators, so it needs no knowledge of the script.

import std/json
import softmax_aide
import windy

type TestApp* = ref object
  link*: AideLink
  count, clicked, asked: int

proc whole(args: JsonNode, key: string): int =
  ## A whole-number argument, or -1.
  if args{key} != nil and args{key}.kind == JInt: args{key}.getInt else: -1

proc startTestApp*(server: string, workspaceId = "ws_test",
    recent = 200): TestApp =
  let
    app = TestApp()
    integer = %*{"type": "integer"}
    link = openAide(
      AideApp(id: "aide_test_app", name: "AIDE test app", kind: "test"),
      coworld = AideCoworld(id: "cow_test", league: "league_test"),
      guide = "A test app. Its sensors and actuators exist to exercise an " &
        "AIDE 2 client.",
      # The first connection carries a credential the peer does not take;
      # the ones after it carry the right one.
      credential = proc(): string =
        inc app.asked
        if app.asked == 1: "wrong-credential" else: "test-credential",
      server = server, workspaceId = workspaceId, recent = recent)
  app.link = link

  let counter = link.sensor("counter",
    "A number the cogent sets with set_counter.",
    subscribe = aideState(100, proc(): JsonNode = %*{"count": app.count}),
    value = %*{"type": "object", "properties": {"count": integer},
      "required": ["count"]})
  let clicks = link.sensor("clicks",
    "One event for each click the cogent asks for with click.",
    subscribe = aideEvents(100, buffer = 8),
    value = %*{"type": "object", "properties": {"n": integer},
      "required": ["n"]})
  discard link.sensor("document", "Some lines of a document.",
    pull = aidePull(proc(args: JsonNode): JsonNode =
      let (first, last) = (args.whole("from"), args.whole("to"))
      if first < 1 or last < first:
        raise newAideError("invalid",
          "from and to must be whole numbers with 1 <= from <= to.")
      let lines = newJArray()
      for number in first .. last:
        lines.add %("line " & $number)
      %*{"lines": lines},
    args = %*{"type": "object", "properties": {
      "from": {"type": "integer", "minimum": 1},
      "to": {"type": "integer", "minimum": 1}}, "required": ["from", "to"]}))
  discard link.sensor("board",
    "The size of a board, pushed; one row of it, pulled.",
    subscribe = aideState(100, proc(): JsonNode = %*{"size": 3}),
    pull = aidePull(proc(args: JsonNode): JsonNode =
      let row = args.whole("row")
      if row notin 1 .. 3:
        raise newAideError("invalid", "row must be 1, 2 or 3.")
      %*{"row": row, "cells": [row, row * 2, row * 3]},
    args = %*{"type": "object", "properties": {
      "row": {"type": "integer", "minimum": 1, "maximum": 3}},
      "required": ["row"]}))
  discard link.sensor("chat_seen", "The chat as this app has it.",
    pull = aidePull(proc(args: JsonNode): JsonNode =
      let messages = newJArray()
      for message in link.messages:
        let entry = %*{"seq": message.seq, "role": message.role,
          "text": message.text}
        if message.asks:
          entry["asks"] = %true
        messages.add entry
      result = %*{"messages": messages, "busy": link.chat.busy,
        "activity": nil}
      if link.chat.activity.len > 0:
        result["activity"] = %link.chat.activity))

  discard link.actuator("echo", "Returns its arguments.",
    proc(args: JsonNode): JsonNode = args)
  discard link.actuator("refuse", "Refuses with the kind asked for.",
    proc(args: JsonNode): JsonNode =
      let kind = args{"kind"}.getStr
      raise newAideError(kind, "Refused as " & kind & ".",
        if kind == "busy": %*{"retry_after_ms": 500} else: nil),
    args = %*{"type": "object", "properties": {"kind": {"enum": ["invalid",
      "failed", "forbidden", "busy", "not_found"]}}, "required": ["kind"]})
  discard link.actuator("set_counter", "Sets the counter.",
    proc(args: JsonNode): JsonNode =
      app.count = args{"count"}.getInt
      counter.changed(),
    args = %*{"type": "object", "properties": {"count": integer},
      "required": ["count"]})
  discard link.actuator("click", "Emits clicks.",
    proc(args: JsonNode): JsonNode =
      for _ in 1 .. args{"times"}.getInt:
        inc app.clicked
        clicks.emit(%*{"n": app.clicked}),
    args = %*{"type": "object", "properties": {
      "times": {"type": "integer", "minimum": 1}}, "required": ["times"]})
  # Answered at once: the message is delivered, and delivered again, behind
  # the answer.
  discard link.actuator("say", "Sends a chat message as the person.",
    proc(args: JsonNode): JsonNode =
      discard link.send(args{"text"}.getStr, args{"context"}),
    args = %*{"type": "object", "properties": {"text": {"type": "string"},
      "context": {"type": "object"}}, "required": ["text"]})
  discard link.actuator("cancel", "Cancels the cogent's work as the person.",
    proc(args: JsonNode): JsonNode = link.cancel())
  app

proc pumpTestLink*(link: AideLink) =
  ## Polls Windy once for the headless test host, then processes AIDE events.
  when defined(windows):
    windy.pollEvents()
  else:
    windy.pollHttp()
  link.processPending()

proc pump*(app: TestApp): seq[AideEvent] =
  ## One frame of the app. Returns what happened, for a test to look at.
  app.link.pumpTestLink()
  result = app.link.take()
  for event in result:
    # A question from the cogent is answered by the person's next message.
    if event.kind == AideMessageAdded and event.message.role == "cogent" and
        event.message.asks:
      discard app.link.send("answer: " & event.message.text)
