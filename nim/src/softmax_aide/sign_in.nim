## Signing in to Softmax from a program with a frame loop. The browser
## sign-in is not written again here: this runs `softmax-sign-in`, the
## program the Rust crate builds and the npm package installs, which saves
## the credential where `softmaxCredential()` reads it. Nothing here blocks
## a frame: start a sign-in, then `poll` it.

import std/[os, osproc, streams, strtabs, strutils]
import workspaces

type
  SignInState* = enum
    SigningIn    ## The person is in the browser.
    SignedIn     ## The credential is saved: `softmaxCredential()` has it.
    SignInFailed ## `error` says why.
  SignIn* = ref object
    process: Process
    state*: SignInState
    url*: string   ## The sign-in page, once known: show it, in case the
                   ## browser did not open.
    error*: string

proc signInProgram*(): string =
  ## The `softmax-sign-in` program to run: the one `SOFTMAX_SIGN_IN` names,
  ## else one beside this program, else one on the PATH. "" without any.
  result = getEnv("SOFTMAX_SIGN_IN")
  if result.len == 0:
    result = getAppDir() / "softmax-sign-in".addFileExt(ExeExt)
    if not fileExists(result):
      result = findExe("softmax-sign-in")

proc startSignIn*(server = softmaxServer(), openBrowser = true,
    program = signInProgram()): SignIn =
  ## Starts a browser sign-in to `server` and returns at once. Call `poll`
  ## each frame until it is no longer `SigningIn`. A link that was refused
  ## for want of a credential asks for it again by itself, so nothing else
  ## needs telling.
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
      args = (if openBrowser: @[] else: @["--no-browser"]),
      env = environment, options = {poStdErrToStdOut})
  except OSError as error:
    result.state = SignInFailed
    result.error = "Couldn't run " & program & ": " & error.msg

proc poll*(signIn: SignIn): SignInState =
  ## Where the sign-in is, without waiting for it.
  if signIn.state == SigningIn:
    # The program's first line is the sign-in page.
    if signIn.url.len == 0 and signIn.process.hasData:
      let line = signIn.process.outputStream.readLine()
      if line.startsWith("http"):
        signIn.url = line
      else:
        signIn.error = line
    let code = signIn.process.peekExitCode()
    if code != -1:
      let said = signIn.process.outputStream.readAll().strip()
      signIn.process.close()
      if code == 0:
        signIn.state = SignedIn
      else:
        signIn.state = SignInFailed
        signIn.error = strip(signIn.error & "\n" & said)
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
