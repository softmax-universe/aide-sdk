## Signing in against the stand-in Softmax every client's sign-in tests use
## (`tests/system/softmax-stand-in.mjs`): the program is run, the browser is
## sent to its page, and the credential it saves is the one this client
## reads. The real softmax.com and the real credentials file are not touched.
##
## Needs Node 24, and `npm ci` and `npm run build` at the repository root:
## the sign-in program run is the npm package's. `SOFTMAX_SIGN_IN` names
## another to test with, such as the Rust crate's.

import std/[httpclient, json, monotimes, os, osproc, streams, strutils, times,
  uri]
import softmax_aide/[sign_in, workspaces]

const Root = currentSourcePath().parentDir.parentDir.parentDir

var program = getEnv("SOFTMAX_SIGN_IN")
if program.len == 0:
  program = Root / "dist" / "sign-in-cli.js"
  doAssert fileExists(program),
    "The sign-in program is not built: run `npm ci && npm run build` in " & Root
  # npm marks it executable when it installs the package.
  inclFilePermissions(program, {fpUserExec})

let
  scratch = getTempDir() / "aide-nim-sign-in-" & $getCurrentProcessId()
  standIn = startProcess("node",
    args = [Root / "tests/system/softmax-stand-in.mjs"],
    options = {poUsePath, poStdErrToStdOut})
  said = parseJson(standIn.outputStream.readLine())
  server = said["server"].getStr
delEnv("SOFTMAX_TOKEN")
putEnv("SOFTMAX_CONFIG_DIR", scratch)
doAssert softmaxCredential(server) == ""

proc settle(signIn: SignIn, done: proc(): bool) =
  let deadline = getMonoTime() + initDuration(seconds = 30)
  while not done():
    doAssert getMonoTime() < deadline, "the sign-in did not get there"
    discard signIn.poll()
    sleep(5)

block signingIn:
  let signIn = startSignIn(server, openBrowser = false, program = program)
  doAssert signIn.poll() == SigningIn, signIn.error
  signIn.settle(proc(): bool = signIn.url.len > 0 or signIn.state != SigningIn)
  doAssert signIn.url.startsWith(server[0 ..< server.len - 4] & "/cli-auth?"),
    signIn.error
  # The browser: the stand-in's page redirects to the program's callback.
  let page = newHttpClient().getContent(signIn.url)
  doAssert "Signed in to Softmax" in page
  signIn.settle(proc(): bool = signIn.state != SigningIn)
  doAssert signIn.state == SignedIn, signIn.error
  # What it saved is what this client, and so a link, reads.
  doAssert softmaxCredential(server) == said["token"].getStr
  doAssert softmaxCredential("https://softmax.com/api") == ""
  when defined(posix):
    doAssert getFilePermissions(scratch / "credentials.yaml") ==
      {fpUserRead, fpUserWrite}

block aSignInGivenUp:
  let signIn = startSignIn(server, openBrowser = false, program = program)
  signIn.settle(proc(): bool = signIn.url.len > 0)
  signIn.cancel()
  doAssert signIn.poll() == SignInFailed and "cancelled" in signIn.error
  # Its callback is gone with it.
  let callback = signIn.url.split("callback=")[1].decodeUrl
  doAssertRaises(CatchableError):
    discard newHttpClient().getContent(callback & "&code=late")

block withoutTheProgram:
  let signIn = startSignIn(server, program = scratch / "nothing-here")
  doAssert signIn.poll() == SignInFailed and "not found" in signIn.error
  doAssertRaises(ValueError):
    discard startSignIn("ws://127.0.0.1:8787", program = program)

standIn.terminate()
discard standIn.waitForExit()
standIn.close()
removeDir(scratch)
echo "PASS sign-in: the program run, the page given, the credential saved and read, a sign-in given up"
