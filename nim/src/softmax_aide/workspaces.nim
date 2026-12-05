## Whose credential to use and which workspace it opens. There is no sign-in
## here: the credential is the one the `softmax login` command saved. Nothing
## here touches the network: the link makes the requests these describe.

import std/[json, options, os, strutils]

const
  DefaultServer* = "https://softmax.com/api"
  # The API's own host, which the `softmax` command also knows. It serves the
  # same routes as the server above without the `/observatory` prefix.
  DefaultApiHost* = "https://softmax-api.softmax.com"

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

proc unquoted(text: string): string =
  result = text.strip()
  if result.len >= 2 and result[0] == result[^1] and result[0] in {'\'', '"'}:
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

proc softmaxCredential*(server = softmaxServer()): string =
  ## The credential to act as the player: `SOFTMAX_TOKEN` when set, else the
  ## one `softmax login` saved for `server`. "" when there is neither.
  result = getEnv("SOFTMAX_TOKEN")
  if result.len > 0:
    return
  let path = getHomeDir() / ".softmax" / "credentials.yaml"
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
  ## credential: that is the socket's first frame.
  ##
  ## softmax.com forwards a WebSocket upgrade only when it carries a header
  ## or a session cookie, and this one carries neither, so for the default
  ## server the socket opens on the API's own host. Another Softmax server
  ## has the API under `/observatory`. A relay's own address is used as it is.
  let api =
    if server.isRelay: server
    elif server == DefaultServer: "wss" & DefaultApiHost[5 .. ^1]
    else: "ws" & server[4 .. ^1] & "/observatory" # http to ws, https to wss.
  api & "/v2/workspaces/" & segment(workspaceId) & "/aide/2/frontend"
