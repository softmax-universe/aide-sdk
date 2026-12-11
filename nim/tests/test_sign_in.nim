## Signing in against the stand-in Softmax + Identity server every client's
## sign-in tests use (`tests/system/softmax-stand-in.mjs`): RFC 8628 Device
## Code authorization, user code reporting, silent refresh of expired tokens,
## cancellation, and shared credential storage. The real softmax.com,
## identity.softmax.com, and real credentials file are never touched.
##
## Needs Node 24, and `npm ci` and `npm run build` at the repository root:
## the sign-in program run is the npm package's. `SOFTMAX_SIGN_IN` names
## another to test with, such as the Rust crate's.

import std/[httpclient, json, monotimes, os, osproc, streams, strutils, times]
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
  issuer = said["issuer"].getStr
delEnv("SOFTMAX_TOKEN")
putEnv("SOFTMAX_CONFIG_DIR", scratch)
putEnv("SOFTMAX_IDENTITY_ISSUER", issuer)
doAssert softmaxCredential(server) == ""

proc settle(signIn: SignIn, done: proc(): bool) =
  let deadline = getMonoTime() + initDuration(seconds = 30)
  while not done():
    doAssert getMonoTime() < deadline, "the sign-in did not get there: " & signIn.error
    discard signIn.poll()
    sleep(5)

block signingInWithDeviceCode:
  let signIn = startSignIn(server, openBrowser = false, program = program)
  doAssert signIn.poll() == SigningIn, signIn.error
  signIn.settle(proc(): bool =
    (signIn.url.len > 0 and signIn.userCode.len > 0) or signIn.state != SigningIn)
  doAssert signIn.url.startsWith(issuer & "/device?user_code="), signIn.error
  doAssert signIn.userCode.startsWith("SOFT-"), signIn.userCode
  # The browser: visiting the verification page approves the device code.
  let page = newHttpClient().getContent(signIn.url)
  doAssert "Signed in to Softmax" in page
  signIn.settle(proc(): bool = signIn.state != SigningIn)
  doAssert signIn.state == SignedIn, signIn.error
  doAssert signIn.error == ""
  # What it saved is what this client, and so a link, reads.
  doAssert softmaxCredential(server) == said["token"].getStr
  doAssert softmaxCredential("https://softmax.com/api") == ""
  when defined(posix):
    doAssert getFilePermissions(scratch / "credentials.yaml") ==
      {fpUserRead, fpUserWrite}

block silentRefreshOfExpiredSession:
  # Seed an expired OAuth session using the stand-in's refresh token; startSignIn
  # should rotate and save the new access token without prompting a URL.
  let expiredYaml =
    "tokens:\n" &
    "  '" & server & "': 'expired-access'\n" &
    "oauth_sessions:\n" &
    "  '" & server & "':\n" &
    "    access_token: 'expired-access'\n" &
    "    refresh_token: '" & said["refreshToken"].getStr & "'\n" &
    "    expires_at: 1000\n" &
    "    issuer: '" & issuer & "'\n" &
    "    client_id: 'softmax-cli'\n" &
    "    resource: 'https://softmax.com/api'\n"
  writeFile(scratch / "credentials.yaml", expiredYaml)
  let signIn = startRefresh(server, program = program)
  signIn.settle(proc(): bool = signIn.state != SigningIn)
  doAssert signIn.state == SignedIn, signIn.error
  doAssert signIn.url.len == 0, "expired refreshable session should not prompt"
  let refreshed = softmaxCredential(server)
  doAssert refreshed.len > 0 and refreshed != "expired-access"

block aSignInGivenUp:
  let signIn = startSignIn(server, openBrowser = false, program = program)
  signIn.settle(proc(): bool = signIn.url.len > 0 or signIn.state != SigningIn)
  doAssert signIn.url.startsWith(issuer & "/device?user_code="), signIn.error
  signIn.cancel()
  doAssert signIn.poll() == SignInFailed and "cancelled" in signIn.error

block withoutTheProgram:
  let signIn = startSignIn(server, program = scratch / "nothing-here")
  doAssert signIn.poll() == SignInFailed and "not found" in signIn.error
  doAssertRaises(ValueError):
    discard startSignIn("ws://127.0.0.1:8787", program = program)

standIn.terminate()
discard standIn.waitForExit()
standIn.close()
removeDir(scratch)
echo "PASS sign-in: device code, user code, silent refresh, credential saved and read, cancellation"
