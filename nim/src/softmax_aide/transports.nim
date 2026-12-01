## The network under the AIDE client: a TLS connection that checks whose
## certificate it is, a WebSocket client that can send request headers and
## offer subprotocols, and one-shot HTTP requests.
##
## Nim's standard library has no WebSocket client, and its asynchronous TLS
## sockets verify a certificate's chain but not that it belongs to the host
## asked for. Both are needed before a credential is sent, so they are here,
## on the standard library alone.

import std/[asyncdispatch, asyncnet, base64, net, strutils, sysrand, uri]

when defined(ssl):
  import std/openssl

const
  MaxMessageBytes = 16 * 1024 * 1024
  MaxHeadBytes = 64 * 1024

type
  TransportError* = object of CatchableError
  HttpStatusError* = object of TransportError
    ## The server answered, but not with what was asked for.
    status*: int
  WebSocket* = ref object
    socket: AsyncSocket
    protocol*: string
    heard*: int ## Frames received, pongs included: proof the peer is alive.
    outbox: seq[string]
    writing, closed: bool
  HttpReply* = object
    status*: int
    body*: string
  Header* = tuple[name, value: string]

proc fail(message: string) {.noreturn.} =
  raise newException(TransportError, message)

proc failStatus(status: int, message: string) {.noreturn.} =
  var error = newException(HttpStatusError, message)
  error.status = status
  raise error

proc dial(url: Uri): Future[AsyncSocket] {.async.} =
  ## Connects to the host of `url`, with TLS for `https` and `wss`.
  let
    secure = url.scheme in ["https", "wss"]
    port =
      if url.port.len > 0: parseInt(url.port)
      elif secure: 443
      else: 80
    socket = newAsyncSocket()
  try:
    if secure:
      when defined(ssl):
        newContext(verifyMode = CVerifyPeer).wrapSocket(socket)
      else:
        fail("Build with -d:ssl to connect to " & url.scheme & "://" &
          url.hostname)
    await socket.connect(url.hostname, Port(port))
    when defined(ssl):
      if secure:
        # The handshake checked the certificate's chain. Whose certificate it
        # is, asyncnet leaves unchecked.
        # asyncnet also returns from a handshake that failed, so ask.
        let certificate = socket.sslHandle.SSL_get_peer_certificate()
        if certificate.isNil:
          fail("No verified TLS connection to " & url.hostname)
        if socket.sslHandle.SSL_get_verify_result() != 0:
          X509_free(certificate)
          fail("The certificate of " & url.hostname & " is not trusted")
        const AlwaysCheckSubject = 0x1.cuint
        let matched = certificate.X509_check_host(url.hostname.cstring,
          url.hostname.len.cint, AlwaysCheckSubject, nil)
        X509_free(certificate)
        if matched != 1:
          fail("The certificate is not " & url.hostname & "'s")
  except CatchableError:
    socket.close()
    raise
  return socket

proc target(url: Uri): string =
  result = if url.path.len > 0: url.path else: "/"
  if url.query.len > 0:
    result.add "?" & url.query

proc host(url: Uri): string =
  if url.port.len > 0: url.hostname & ":" & url.port else: url.hostname

proc checked(value: string): string =
  ## Header values come from callers. A line break would start another header.
  if value.contains({'\r', '\n'}):
    fail("A request header holds a line break")
  value

proc readHead(socket: AsyncSocket): Future[tuple[status: int,
    headers: seq[Header]]] {.async.} =
  ## Reads a response's status line and headers. Names are lowercased.
  var bytes = 0
  let statusLine = await socket.recvLine()
  let words = statusLine.splitWhitespace()
  if words.len < 2 or not words[0].startsWith("HTTP/"):
    fail("The server did not answer with HTTP")
  try:
    result.status = parseInt(words[1])
  except ValueError:
    fail("The server did not answer with HTTP")
  while true:
    let line = await socket.recvLine()
    # recvLine gives "\r\n" for an empty line and "" for a closed socket.
    if line.len == 0:
      fail("The connection closed before the response headers ended")
    if line == "\r\n":
      break
    bytes += line.len
    if bytes > MaxHeadBytes:
      fail("The response headers are too large")
    let colon = line.find(':')
    if colon > 0:
      result.headers.add (line[0 ..< colon].toLowerAscii(),
        line[colon + 1 .. ^1].strip())

proc header(headers: seq[Header], name: string): string =
  for header in headers:
    if header.name == name:
      return header.value

proc recvExactly(socket: AsyncSocket, size: int): Future[string] {.async.} =
  if size == 0:
    return ""
  result = await socket.recv(size)
  if result.len != size:
    fail("The connection closed")

proc httpRequest*(verb, url: string, headers: seq[Header] = @[],
    body = ""): Future[HttpReply] {.async.} =
  ## One HTTP/1.1 exchange on its own connection. Redirects are not followed:
  ## the credential in `headers` goes only to the host of `url`.
  let parsed = parseUri(url)
  var request = verb & " " & parsed.target & " HTTP/1.1\r\nHost: " &
    parsed.host & "\r\nConnection: close\r\nAccept: application/json\r\n" &
    "Content-Length: " & $body.len & "\r\n"
  for (name, value) in headers:
    request.add checked(name) & ": " & checked(value) & "\r\n"
  let socket = await dial(parsed)
  try:
    await socket.send(request & "\r\n" & body)
    let head = await socket.readHead()
    result.status = head.status
    if head.headers.header("transfer-encoding").toLowerAscii() == "chunked":
      while true:
        let line = (await socket.recvLine()).split(';')[0].strip()
        if line.len == 0:
          fail("The connection closed inside the response")
        let size = fromHex[int](line)
        if size == 0:
          break
        if result.body.len + size > MaxMessageBytes:
          fail("The response is too large")
        result.body.add await socket.recvExactly(size)
        discard await socket.recvExactly(2)
    else:
      let length = head.headers.header("content-length")
      if length.len > 0:
        let size = parseInt(length)
        if size > MaxMessageBytes:
          fail("The response is too large")
        result.body = await socket.recvExactly(size)
      else:
        while result.body.len <= MaxMessageBytes:
          let part = await socket.recv(64 * 1024)
          if part.len == 0:
            break
          result.body.add part
  finally:
    socket.close()

proc frame(opcode: int, payload: string): string =
  ## One final frame, masked as a client's must be.
  result.add char(0x80 or opcode)
  if payload.len < 126:
    result.add char(0x80 or payload.len)
  elif payload.len <= 0xFFFF:
    result.add char(0x80 or 126)
    result.add char(payload.len shr 8)
    result.add char(payload.len and 0xFF)
  else:
    result.add char(0x80 or 127)
    for shift in countdown(56, 0, 8):
      result.add char((payload.len shr shift) and 0xFF)
  let mask = urandom(4)
  for byte in mask:
    result.add char(byte)
  for index, value in payload:
    result.add char(uint8(value) xor mask[index mod 4])

proc write(socket: WebSocket) {.async.} =
  ## Sends queued frames one at a time, so two senders never interleave.
  socket.writing = true
  try:
    while socket.outbox.len > 0 and not socket.closed:
      let next = socket.outbox[0]
      socket.outbox.delete(0)
      await socket.socket.send(next)
  except CatchableError:
    # The reader finds the same failure and reports it.
    socket.closed = true
  finally:
    socket.writing = false

proc enqueue(socket: WebSocket, opcode: int, payload: string) =
  if socket.closed:
    return
  socket.outbox.add frame(opcode, payload)
  if not socket.writing:
    asyncCheck socket.write()

proc send*(socket: WebSocket, text: string) =
  ## Queues one text message. A failure shows up in `receive`.
  socket.enqueue(0x1, text)

proc ping*(socket: WebSocket) =
  socket.enqueue(0x9, "")

proc close*(socket: WebSocket) =
  ## Closes the connection. A pending `receive` then fails.
  if socket == nil or socket.closed:
    return
  socket.closed = true
  socket.outbox.setLen(0)
  if not socket.socket.isClosed:
    socket.socket.close()

proc openWebSocket*(url: string, protocols: seq[string] = @[],
    headers: seq[Header] = @[]): Future[WebSocket] {.async.} =
  ## Opens a WebSocket, offering `protocols` and sending `headers` with the
  ## upgrade request. A server that refuses the upgrade raises
  ## `HttpStatusError`; one that picks none of `protocols` is refused here.
  let parsed = parseUri(url)
  var request = "GET " & parsed.target & " HTTP/1.1\r\nHost: " &
    parsed.host & "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" &
    "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: " &
    base64.encode(urandom(16)) & "\r\n"
  if protocols.len > 0:
    request.add "Sec-WebSocket-Protocol: " & checked(protocols.join(", ")) &
      "\r\n"
  for (name, value) in headers:
    request.add checked(name) & ": " & checked(value) & "\r\n"
  let socket = await dial(parsed)
  try:
    await socket.send(request & "\r\n")
    let head = await socket.readHead()
    if head.status != 101 or
        head.headers.header("upgrade").toLowerAscii() != "websocket":
      failStatus(head.status,
        "The server refused the WebSocket (HTTP " & $head.status & ")")
    let protocol = head.headers.header("sec-websocket-protocol")
    if protocols.len > 0 and protocol notin protocols:
      fail("The server speaks none of: " & protocols.join(", "))
    return WebSocket(socket: socket, protocol: protocol)
  except CatchableError:
    socket.close()
    raise

proc receive*(socket: WebSocket): Future[string] {.async.} =
  ## The next whole text or binary message. Pings are answered on the way.
  ## Raises `TransportError` when the connection ends.
  var message = ""
  while true:
    if socket.closed:
      fail("The connection closed")
    let head = await socket.socket.recvExactly(2)
    inc socket.heard
    let
      final = (uint8(head[0]) and 0x80) != 0
      opcode = int(uint8(head[0]) and 0x0F)
      masked = (uint8(head[1]) and 0x80) != 0
    var size = int(uint8(head[1]) and 0x7F)
    if size == 126:
      let wide = await socket.socket.recvExactly(2)
      size = (int(uint8(wide[0])) shl 8) or int(uint8(wide[1]))
    elif size == 127:
      let wide = await socket.socket.recvExactly(8)
      if uint8(wide[0]) != 0 or uint8(wide[1]) != 0 or uint8(wide[2]) != 0 or
          uint8(wide[3]) != 0:
        fail("The server sent a frame too large to read")
      size = 0
      for index in 4 .. 7:
        size = (size shl 8) or int(uint8(wide[index]))
    if message.len + size > MaxMessageBytes:
      fail("The server sent a message too large to read")
    let mask = if masked: await socket.socket.recvExactly(4) else: ""
    var payload = await socket.socket.recvExactly(size)
    if masked:
      for index in 0 ..< payload.len:
        payload[index] = char(uint8(payload[index]) xor
          uint8(mask[index mod 4]))
    case opcode
    of 0x0, 0x1, 0x2:
      message.add payload
      if final:
        return message
    of 0x8:
      socket.enqueue(0x8, payload)
      let code =
        if payload.len >= 2:
          (int(uint8(payload[0])) shl 8) or int(uint8(payload[1]))
        else: 1005
      # Let the answering close frame leave before the socket goes.
      await sleepAsync(0)
      socket.close()
      fail("The server closed the connection (" & $code & ")")
    of 0x9:
      socket.enqueue(0xA, payload)
    of 0xA:
      discard
    else:
      fail("The server sent a frame this client cannot read")
