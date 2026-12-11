## Whose credential to use and which workspace it opens. The credential is
## the one a sign-in saved: `softmax_aide/sign_in`, another Softmax client or
## the `softmax login` command. Nothing here touches the network: the link
## makes the requests these describe.

import std/[json, options, os, strutils]

const
  DefaultServer* = "https://softmax.com/api"

type
  SignedOutError* = object of CatchableError
    ## Softmax does not know the credential: run `softmax login` again.
  WorkspaceError* = object of CatchableError
  Workspace* = object
    id*: string       ## The id every AIDE route is keyed by.
    playerId*: string ## The cogent the workspace belongs to.
    status*: string   ## `ready`, `provisioning`, `stopped`, `suspended`, ...

proc softmaxServer*(): string =
  ## The API server the `softmax` command talks to.
  result = getEnv("SOFTMAX_API_URL", DefaultServer)
  result.removeSuffix('/')

proc stripYamlComment(text: string): string =
  var quote = '\0'
  var i = 0
  while i < text.len:
    let ch = text[i]
    if quote == '\'':
      if ch == '\'':
        if i + 1 < text.len and text[i + 1] == '\'':
          inc i
        else:
          quote = '\0'
    elif quote == '"':
      if ch == '\\':
        inc i
      elif ch == '"':
        quote = '\0'
    else:
      if ch in {'\'', '"'}:
        quote = ch
      elif ch == '#' and (i == 0 or text[i - 1] in {' ', '\t'}):
        return text[0 ..< i].strip(leading = false)
    inc i
  text.strip(leading = false)

proc unquoted(text: string): string =
  result = stripYamlComment(text).strip()
  if result.len >= 2 and result[0] == '\'' and result[^1] == '\'':
    result = result[1 ..< result.high].replace("''", "'")
  elif result.len >= 2 and result[0] == '"' and result[^1] == '"':
    result = result[1 ..< result.high]

proc savedCredential*(credentials, server: string): string =
  ## The account credential for `server` in the text of the `softmax`
  ## command's credentials file, or "" when it holds none.
  var inTokens = false
  for line in credentials.splitLines():
    if line.strip().len == 0 or line.strip().startsWith("#"):
      continue
    if line[0] notin {' ', '\t'}:
      inTokens = line.strip() == "tokens:"
      continue
    let separator = line.find(": ")
    if inTokens and separator > 0 and
        line[0 ..< separator].unquoted == server:
      return line[separator + 2 .. ^1].unquoted

proc softmaxWorkspace*(): string =
  ## The workspace `SOFTMAX_WORKSPACE_ID` names, or "" to look up the
  ## account's own. Naming one is how a program is pointed at a stand-in
  ## relay, which has no account to look a workspace up for.
  getEnv("SOFTMAX_WORKSPACE_ID")

proc credentialsFile*(): string =
  ## The file every Softmax client and the `softmax` command keep credentials
  ## in: `credentials.yaml` in `SOFTMAX_CONFIG_DIR`, or in `~/.softmax`.
  getEnv("SOFTMAX_CONFIG_DIR", getHomeDir() / ".softmax") / "credentials.yaml"

proc softmaxCredential*(server = softmaxServer()): string =
  ## The credential to act as the player: `SOFTMAX_TOKEN` when set, else the
  ## one saved for `server` by a sign-in in any Softmax client or by
  ## `softmax login`. "" when there is neither.
  result = getEnv("SOFTMAX_TOKEN")
  if result.len > 0:
    return
  let path = credentialsFile()
  if fileExists(path):
    try:
      result = savedCredential(readFile(path), server)
    except IOError:
      result = ""

proc segment*(id: string): string =
  ## Ids go into request paths. Refuse one that would change the path.
  if id.len == 0 or not id.allCharsInSet(Letters + Digits + {'-', '_'}):
    raise newException(WorkspaceError, "Softmax sent an unusable identifier")
  id

proc workspaceOf*(status: int, body: string): Option[Workspace] =
  ## The workspace in the platform's answer to a lookup or a resume, or none
  ## when the account has no workspace.
  if status in [401, 403]:
    raise newException(SignedOutError, "Not signed in to Softmax")
  if status notin 200 .. 299:
    raise newException(WorkspaceError,
      "Softmax answered " & $status & ": " & body[0 ..< min(body.len, 300)])
  var record: JsonNode
  try:
    record = parseJson(body)
  except CatchableError:
    raise newException(WorkspaceError, "Softmax sent an unreadable workspace")
  if record.kind == JNull:
    return none(Workspace)
  let workspace = Workspace(
    id: record{"provisioning_id"}.getStr,
    playerId: record{"player_id"}.getStr,
    status: record{"status"}.getStr
  )
  discard segment(workspace.id)
  discard segment(workspace.playerId)
  some(workspace)

proc stopped*(workspace: Workspace): bool =
  workspace.status in ["stopping", "stopped", "suspended"]

proc lookupUrl*(server: string): string =
  ## Where a GET returns the account's workspace, without waking it.
  server & "/observatory/v2/hermes"

proc resumeUrl*(server: string, workspace: Workspace): string =
  ## Where a PUT of `ResumeBody` asks a stopped workspace to run again.
  server & "/observatory/v2/cogents/" & segment(workspace.playerId) &
    "/hermes/lifecycle"

const ResumeBody* = """{"desired_state":"running"}"""

proc isRelay*(server: string): bool =
  ## A server given as a WebSocket address is a relay itself, such as a local
  ## stand-in: there is no platform behind it to look a workspace up on.
  server.startsWith("ws://") or server.startsWith("wss://")

proc socketUrl*(server, workspaceId: string): string =
  ## Where an app's socket to the workspace's relay opens. It carries no
  ## credential: that is the socket's first frame. A Softmax server has the
  ## API under `/observatory`. A relay's own address is used as it is.
  let api =
    if server.isRelay: server
    else: "ws" & server[4 .. ^1] & "/observatory" # http to ws, https to wss.
  api & "/v2/workspaces/" & segment(workspaceId) & "/aide/2/frontend"
