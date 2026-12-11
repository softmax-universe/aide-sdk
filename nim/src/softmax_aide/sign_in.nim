## Signing in to Softmax from a program with a frame loop. The RFC 8628 Device
## Code flow and automatic token refresh are not written again here: this runs
## `softmax-sign-in`, the program the Rust crate builds and the npm package
## installs, which saves the credential where `softmaxCredential()` reads it.
## Nothing here blocks a frame: start a sign-in or refresh, then `poll` it.

import std/[os, osproc, strtabs, strutils]
when defined(posix):
  import std/posix
elif defined(windows):
  import std/winlean
import workspaces

type
  SignInState* = enum
    SigningIn    ## Waiting for the person or an automatic token refresh.
    SignedIn     ## The credential is saved: `softmaxCredential()` has it.
    SignInFailed ## `error` says why.
  SignIn* = ref object
    process: Process
    buf: string
    state*: SignInState
    url*: string      ## The verification page, once known: show it, in case
                      ## the browser did not open.
    userCode*: string ## The Device Code `user_code` to enter or confirm, once
                      ## known.
    error*: string

when defined(windows):
  proc peekNamedPipe(hNamedPipe: Handle, lpBuffer: pointer, nBufferSize: DWORD,
      lpBytesRead: ptr DWORD, lpTotalBytesAvail: ptr DWORD,
      lpBytesLeftThisMessage: ptr DWORD): WINBOOL {.
      stdcall, dynlib: "kernel32", importc: "PeekNamedPipe".}

proc signInProgram*(): string =
  ## The `softmax-sign-in` program to run: the one `SOFTMAX_SIGN_IN` names,
  ## else one beside this program, else one on the PATH. "" without any.
  result = getEnv("SOFTMAX_SIGN_IN")
  if result.len == 0:
    result = getAppDir() / "softmax-sign-in".addFileExt(ExeExt)
    if not fileExists(result):
      result = findExe("softmax-sign-in")

proc consumeLine(signIn: SignIn, rawLine: string) =
  let line = rawLine.strip()
  if line.len == 0:
    return
  if signIn.url.len == 0 and line.startsWith("http"):
    signIn.url = line
  elif signIn.userCode.len == 0 and line.startsWith("Code: "):
    signIn.userCode = line[6 .. ^1].strip()
  elif line == "Signed in to Softmax.":
    discard
  else:
    if signIn.error.len > 0:
      signIn.error.add "\n"
    signIn.error.add line

proc consumeBufferedLines(signIn: SignIn) =
  while true:
    let nl = signIn.buf.find('\n')
    if nl < 0:
      break
    let line = signIn.buf[0 ..< nl]
    signIn.buf.delete(0 .. nl)
    signIn.consumeLine(line)

proc drainOutput(signIn: SignIn) =
  when defined(posix):
    let fd = cint(signIn.process.outputHandle)
    var chunk: array[4096, char]
    while true:
      let n = posix.read(fd, addr chunk[0], chunk.len)
      if n > 0:
        let start = signIn.buf.len
        signIn.buf.setLen(start + int(n))
        copyMem(addr signIn.buf[start], addr chunk[0], int(n))
      else:
        break
    signIn.consumeBufferedLines()
  elif defined(windows):
    let handle = Handle(signIn.process.outputHandle)
    var chunk: array[4096, char]
    while true:
      var avail: DWORD = 0
      if peekNamedPipe(handle, nil, 0, nil, addr avail, nil) == 0 or avail == 0:
        break
      let want = DWORD(min(int(avail), chunk.len))
      var got: DWORD = 0
      if readFile(handle, addr chunk[0], want, addr got, nil) == 0 or got == 0:
        break
      let start = signIn.buf.len
      signIn.buf.setLen(start + int(got))
      copyMem(addr signIn.buf[start], addr chunk[0], int(got))
    signIn.consumeBufferedLines()

proc startHelper(server: string, args: seq[string], program: string): SignIn =
  if server.isRelay:
    raise newException(ValueError, "A relay has no sign-in: " & server)
  result = SignIn()
  if program.len == 0 or not fileExists(program):
    result.state = SignInFailed
    result.error = "The softmax-sign-in program was not found. Put it " &
      "beside this program or on the PATH, or name it in SOFTMAX_SIGN_IN."
    return
  let environment = newStringTable(modeStyleInsensitive)
  for name, value in envPairs():
    environment[name] = value
  environment["SOFTMAX_API_URL"] = server
  try:
    result.process = startProcess(program,
      args = args,
      env = environment, options = {poStdErrToStdOut})
    when defined(posix):
      let fd = cint(result.process.outputHandle)
      let flags = fcntl(fd, F_GETFL, 0)
      if flags >= 0:
        discard fcntl(fd, F_SETFL, flags or O_NONBLOCK)
  except OSError as error:
    result.state = SignInFailed
    result.error = "Couldn't run " & program & ": " & error.msg

proc startSignIn*(server = softmaxServer(), openBrowser = true,
    program = signInProgram()): SignIn =
  ## Starts a sign-in (or silent refresh if an expired refreshable session is
  ## saved) for `server` and returns at once. Call `poll` each frame until it
  ## is no longer `SigningIn`. A link that was refused for want of a credential
  ## asks for it again by itself, so nothing else needs telling.
  startHelper(server, (if openBrowser: @[] else: @["--no-browser"]), program)

proc startRefresh*(server = softmaxServer(), program = signInProgram()): SignIn =
  ## Starts a non-blocking silent token refresh (`softmax-sign-in --refresh`)
  ## without prompting the user. Poll until it is `SignedIn` (refreshed or
  ## already valid) or `SignInFailed` (interactive sign-in is required).
  startHelper(server, @["--refresh"], program)

proc poll*(signIn: SignIn): SignInState =
  ## Where the sign-in is, without waiting for it.
  if signIn.state == SigningIn:
    signIn.drainOutput()
    let code = signIn.process.peekExitCode()
    if code != -1:
      signIn.drainOutput()
      if signIn.buf.len > 0:
        signIn.consumeLine(signIn.buf)
        signIn.buf.setLen(0)
      signIn.process.close()
      if code == 0:
        signIn.state = SignedIn
        signIn.error = ""
      else:
        signIn.state = SignInFailed
        signIn.error = signIn.error.strip()
        if signIn.error.len == 0:
          signIn.error = "The sign-in failed"
  signIn.state

proc cancel*(signIn: SignIn) =
  ## Gives up a sign-in that has not ended, as when its window is closed.
  if signIn.state == SigningIn:
    signIn.process.terminate()
    discard signIn.process.waitForExit()
    signIn.process.close()
    signIn.state = SignInFailed
    signIn.error = "The sign-in was cancelled"
