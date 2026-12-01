## Whose credential to use and which workspace it opens. There is no sign-in
## here: the credential is the one the `softmax login` command saved.

import std/[asyncdispatch, json, options, os, strutils]
import transports

const DefaultServer* = "https://softmax.com/api"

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

proc authorized(token: string): seq[Header] =
  @[("Authorization", "Bearer " & token)]

proc workspaceOf(reply: HttpReply): Option[Workspace] =
  if reply.status in [401, 403]:
    raise newException(SignedOutError, "Not signed in to Softmax")
  if reply.status notin 200 .. 299:
    raise newException(WorkspaceError,
      "Softmax answered " & $reply.status & ": " & reply.body[0 ..<
        min(reply.body.len, 300)])
  var record: JsonNode
  try:
    record = parseJson(reply.body)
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

proc currentWorkspace*(server, token: string): Future[Option[Workspace]]
    {.async.} =
  ## The account's workspace, without waking or creating one.
  return workspaceOf(await httpRequest("GET",
    server & "/observatory/v2/hermes", authorized(token)))

proc stopped*(workspace: Workspace): bool =
  workspace.status in ["stopping", "stopped", "suspended"]

proc resumeWorkspace*(server, token: string,
    workspace: Workspace): Future[Workspace] {.async.} =
  ## Asks a stopped workspace to run again.
  let resumed = workspaceOf(await httpRequest("PUT",
    server & "/observatory/v2/cogents/" & segment(workspace.playerId) &
      "/hermes/lifecycle",
    authorized(token) & @[("Content-Type", "application/json")],
    $(%*{"desired_state": "running"})))
  if resumed.isNone:
    raise newException(WorkspaceError, "Softmax resumed no workspace")
  return resumed.get
