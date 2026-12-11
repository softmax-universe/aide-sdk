// The Node entry's RFC 8628 Device Code sign-in, shared credential file, automatic refresh_token rotation,
// SoftmaxAccount, and `softmax-sign-in` CLI against the stand-in Softmax + Identity server.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_CLIENT_ID,
  DEFAULT_IDENTITY_ISSUER,
  DEFAULT_RESOURCE,
  DEFAULT_SCOPES,
  SoftmaxAccount,
  credentialsFile,
  forgetCredential,
  getValidCredential,
  isSessionExpired,
  readOAuthSession,
  saveCredential,
  saveOAuthSession,
  savedCredential,
  savedOAuthSession,
  signIn,
  softmaxClientId,
  softmaxCredential,
  softmaxIdentityIssuer,
  softmaxResource,
  softmaxScopes,
  softmaxServer,
  withCredential,
  withOAuthSession,
} from '@softmax-universe/aide/node'
import { STAND_IN_WORKSPACE, startSoftmaxStandIn } from './softmax-stand-in.mjs'

// Nothing here reads or writes the real credentials file, whatever the environment the tests were started in.
const scratch = mkdtempSync(join(tmpdir(), 'aide-sign-in-'))
delete process.env.SOFTMAX_TOKEN
delete process.env.SOFTMAX_API_URL
delete process.env.SOFTMAX_IDENTITY_ISSUER
delete process.env.SOFTMAX_IDENTITY_CLIENT_ID
delete process.env.SOFTMAX_IDENTITY_RESOURCE
delete process.env.SOFTMAX_IDENTITY_SCOPES
process.env.SOFTMAX_CONFIG_DIR = join(scratch, 'unused')

assert.equal(softmaxServer(), 'https://softmax.com/api')
assert.equal(softmaxIdentityIssuer(), DEFAULT_IDENTITY_ISSUER)
assert.equal(softmaxClientId(), DEFAULT_CLIENT_ID)
assert.equal(softmaxResource(), DEFAULT_RESOURCE)
assert.equal(softmaxScopes(), DEFAULT_SCOPES)
assert.equal(credentialsFile(), join(scratch, 'unused', 'credentials.yaml'))

// 1. Credentials file editing, backwards compatibility with legacy tokens, and OAuth session persistence.
const SAVED = `player_sessions:
  https://softmax.com/api:
    active: ply_1
    cache:
      ply_1:
        expires_at: '2027-01-01T00:00:00Z'
        token: a-player-session
  http://localhost:3102/api:
    active: null
    cache: {}
tokens:
  http://localhost:3102/api: local-credential
  'https://softmax.com/api': "the-credential"
`
assert.equal(savedCredential(SAVED, 'https://softmax.com/api'), 'the-credential')
assert.equal(savedCredential(SAVED, 'http://localhost:3102/api'), 'local-credential')
assert.equal(savedCredential(SAVED, 'https://other.example/api'), null)
assert.equal(savedCredential('', 'https://softmax.com/api'), null)
assert.equal(savedCredential('player_sessions: {}\ntokens: {}\n', 'https://softmax.com/api'), null)

const FIRST = "tokens:\n  'https://softmax.com/api': 'new'\n"
assert.equal(withCredential('', 'https://softmax.com/api', 'new'), FIRST)
assert.equal(
  withCredential('player_sessions: {}\ntokens: {}\n', 'https://softmax.com/api', 'new'),
  'player_sessions: {}\n' + FIRST
)
assert.equal(withCredential(SAVED, 'https://softmax.com/api', 'the-credential'), SAVED)
assert.equal(
  withCredential(SAVED, 'https://softmax.com/api', 'new'),
  `player_sessions:
  http://localhost:3102/api:
    active: null
    cache: {}
tokens:
  'https://softmax.com/api': 'new'
  http://localhost:3102/api: local-credential
`
)
const one = withCredential(withCredential('', 'https://softmax.com/api', 'new'), 'http://localhost:3102/api', 'local')
const none = withCredential(withCredential(one, 'https://softmax.com/api', null), 'http://localhost:3102/api', null)
assert.equal(none, 'tokens: {}\n')
assert.throws(() => withCredential('tokens: {a: b}\n', 'https://softmax.com/api', 'new'), /cannot edit/)
assert.throws(() => withCredential('', 'https://softmax.com/api', 'two\nlines'), /control characters/)
// Apostrophes in opaque tokens escape and round-trip cleanly via YAML single-quote doubling.
assert.equal(
  savedCredential(withCredential('', 'https://softmax.com/api', "it's-opaque"), 'https://softmax.com/api'),
  "it's-opaque"
)

{
  // OAuth session round-trip (including apostrophes and YAML inline comments) and external-token override safety.
  const session = {
    accessToken: 'access-1',
    refreshToken: "refresh's-1",
    expiresAt: 1_900_000_000,
    issuer: 'https://identity.softmax.com',
    clientId: 'softmax-cli',
    resource: 'https://softmax.com/api',
    scope: DEFAULT_SCOPES,
  }
  const yaml = withOAuthSession(SAVED, 'https://softmax.com/api', session)
  assert.equal(savedCredential(yaml, 'https://softmax.com/api'), 'access-1')
  assert.deepEqual(savedOAuthSession(yaml, 'https://softmax.com/api'), session)
  assert.equal(savedOAuthSession(yaml, 'http://localhost:3102/api'), null)

  // Inline YAML comments do not corrupt refresh tokens or disable expiry.
  const commented = `tokens:\n  'https://softmax.com/api': 'access-1' # active\noauth_sessions:\n  'https://softmax.com/api': # section\n    access_token: 'access-1'\n    refresh_token: 'rot''1' # rotated\n    expires_at: 1000 # expired\n    issuer: 'https://identity.softmax.com'\n    client_id: 'softmax-cli'\n`
  const parsedCommented = savedOAuthSession(commented, 'https://softmax.com/api')
  assert.equal(parsedCommented.refreshToken, "rot'1")
  assert.equal(parsedCommented.expiresAt, 1000)
  // Malformed expires_at fails safe to expired (0).
  const malformedExp = commented.replace('expires_at: 1000 # expired', 'expires_at: bogus')
  assert.equal(savedOAuthSession(malformedExp, 'https://softmax.com/api').expiresAt, 0)

  // External replacement of `tokens[server]` invalidates the stale oauth_sessions entry.
  const overridden = yaml.replace("'access-1'", "'legacy-token'")
  assert.equal(savedCredential(overridden, 'https://softmax.com/api'), 'legacy-token')
  assert.equal(savedOAuthSession(overridden, 'https://softmax.com/api'), null)
  // Forgetting clears both tokens and oauth_sessions.
  const forgotten = withCredential(yaml, 'https://softmax.com/api', null)
  assert.equal(savedCredential(forgotten, 'https://softmax.com/api'), null)
  assert.equal(savedOAuthSession(forgotten, 'https://softmax.com/api'), null)
}

const standIn = await startSoftmaxStandIn({ interval: 0.05 })
const file = join(scratch, 'softmax', 'credentials.yaml')

// 2. Full RFC 8628 Device Code flow: authorize -> authorization_pending -> approval -> token issuance & 0600 save.
{
  standIn.pendingBeforeApprove = 2
  const opened = Promise.withResolvers()
  let receivedInfo = null
  const signedIn = signIn({
    server: standIn.server,
    issuer: standIn.issuer,
    file,
    onDeviceCode: (info) => {
      receivedInfo = info
    },
    openUrl: opened.resolve,
  })
  const url = await opened.promise
  assert.ok(receivedInfo, 'onDeviceCode was called')
  assert.equal(url, receivedInfo.verificationUriComplete)
  assert.ok(url.startsWith(`${standIn.issuer}/device?user_code=`))
  assert.ok(receivedInfo.userCode.startsWith('SOFT-'))

  const page = await (await fetch(url)).text()
  assert.match(page, /Signed in to Softmax/)
  const token = await signedIn
  assert.equal(token, standIn.token)
  standIn.pendingBeforeApprove = 0

  // Verify authorize request parameters match production defaults.
  assert.deepEqual(standIn.deviceRequests.at(-1), {
    client_id: DEFAULT_CLIENT_ID,
    scope: DEFAULT_SCOPES,
    resource: DEFAULT_RESOURCE,
  })
  // Verify at least 3 polls (2 pending + 1 success) happened for device_code grant.
  const devicePolls = standIn.tokenRequests.filter(
    (req) => req.grant_type === 'urn:ietf:params:oauth:grant-type:device_code'
  )
  assert.ok(devicePolls.length >= 3, `expected >= 3 polls, got ${devicePolls.length}`)

  // Verify persisted credential, OAuth session metadata, and strict 0600/0700 permissions.
  assert.equal(softmaxCredential(standIn.server, file), token)
  const saved = readOAuthSession(standIn.server, file)
  assert.ok(saved)
  assert.equal(saved.accessToken, token)
  assert.equal(saved.refreshToken, standIn.refreshToken)
  assert.equal(saved.issuer, standIn.issuer)
  assert.equal(saved.clientId, DEFAULT_CLIENT_ID)
  assert.equal(saved.resource, DEFAULT_RESOURCE)
  assert.equal(isSessionExpired(saved), false)
  if (process.platform !== 'win32') {
    assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.equal(statSync(dirname(file)).mode & 0o777, 0o700)
  }
}

// 3. RFC 8628 `slow_down` backoff adds +5 seconds to the polling interval.
{
  const originalSetTimeout = globalThis.setTimeout
  const recordedDelays = []
  globalThis.setTimeout = (fn, ms, ...rest) => {
    recordedDelays.push(ms)
    return originalSetTimeout(fn, Math.min(ms ?? 0, 15), ...rest)
  }
  try {
    standIn.slowDownCount = 1
    const opened = Promise.withResolvers()
    const signedIn = signIn({
      server: standIn.server,
      issuer: standIn.issuer,
      file,
      force: true,
      openUrl: opened.resolve,
    })
    const url = await opened.promise
    await fetch(url)
    const token = await signedIn
    assert.equal(token, standIn.token)
    assert.ok(
      recordedDelays.some((ms) => ms >= 5000),
      `expected slow_down to add +5000ms backoff, saw delays: ${JSON.stringify(recordedDelays)}`
    )
  } finally {
    globalThis.setTimeout = originalSetTimeout
    standIn.slowDownCount = 0
  }
}

// 4. Automatic refresh_token rotation, concurrent rotation race safety, and expired-session silent refresh in signIn().
{
  const current = readOAuthSession(standIn.server, file)
  assert.ok(current?.refreshToken)
  const oldRefresh = current.refreshToken
  // Mark session expired on disk.
  saveOAuthSession({ ...current, expiresAt: Math.floor(Date.now() / 1000) - 60 }, standIn.server, file)
  assert.equal(isSessionExpired(readOAuthSession(standIn.server, file)), true)

  // Concurrent calls to getValidCredential coalesce and rotate the single-use refresh token ONCE.
  standIn.tokenRequests.length = 0
  standIn.refreshDelayMs = 40
  const [tokA, tokB, tokC] = await Promise.all([
    getValidCredential({ server: standIn.server, file }),
    getValidCredential({ server: standIn.server, file }),
    getValidCredential({ server: standIn.server, file }),
  ])
  standIn.refreshDelayMs = 0
  assert.equal(tokA, standIn.token)
  assert.equal(tokB, tokA)
  assert.equal(tokC, tokA)
  const refreshCalls = standIn.tokenRequests.filter((r) => r.grant_type === 'refresh_token')
  assert.equal(refreshCalls.length, 1, 'concurrent refresh must only send one refresh_token request')
  assert.equal(refreshCalls[0].refresh_token, oldRefresh)
  const rotated = readOAuthSession(standIn.server, file)
  assert.notEqual(rotated.refreshToken, oldRefresh)
  assert.equal(rotated.refreshToken, standIn.refreshToken)

  // Expired session + signIn() refreshes silently WITHOUT prompting the user or opening the browser.
  saveOAuthSession({ ...rotated, expiresAt: Math.floor(Date.now() / 1000) - 60 }, standIn.server, file)
  let prompted = false
  const silentlyRefreshed = await signIn({
    server: standIn.server,
    issuer: standIn.issuer,
    file,
    openUrl: () => {
      prompted = true
    },
  })
  assert.equal(prompted, false, 'expired refreshable session should refresh without prompting')
  assert.equal(silentlyRefreshed, standIn.token)
  assert.equal(readOAuthSession(standIn.server, file).refreshToken, standIn.refreshToken)

  // Transient 500 during refresh preserves stored credentials instead of wiping them.
  const beforeTransient = readOAuthSession(standIn.server, file)
  saveOAuthSession({ ...beforeTransient, expiresAt: Math.floor(Date.now() / 1000) - 60 }, standIn.server, file)
  standIn.failRefreshWith = 500
  await assert.rejects(getValidCredential({ server: standIn.server, file }), /HTTP 500|temporarily unavailable/)
  // Unknown OAuth error strings must never be echoed verbatim (prevents secret reflection).
  standIn.failRefreshWith = 'secret-refresh-token-echo'
  const echoErr = await getValidCredential({ server: standIn.server, file }).catch((e) => e)
  assert.equal(echoErr.message, 'Softmax sign-in failed (HTTP 400)')
  assert.doesNotMatch(echoErr.message, /secret-refresh-token-echo/)
  standIn.failRefreshWith = null
  assert.equal(readOAuthSession(standIn.server, file).refreshToken, beforeTransient.refreshToken)

  // invalid_grant clears stale credentials, and signIn() falls back cleanly to Device Code.
  saveOAuthSession(
    { ...beforeTransient, refreshToken: 'revoked-refresh-secret', expiresAt: Math.floor(Date.now() / 1000) - 60 },
    standIn.server,
    file
  )
  assert.equal(await getValidCredential({ server: standIn.server, file }), null)
  assert.equal(softmaxCredential(standIn.server, file), null)

  // Expired revoked session in signIn() falls back to Device Code cleanly.
  saveOAuthSession(
    { ...beforeTransient, refreshToken: 'revoked-refresh-secret', expiresAt: Math.floor(Date.now() / 1000) - 60 },
    standIn.server,
    file
  )
  const fallbackOpened = Promise.withResolvers()
  const fallbackSignIn = signIn({
    server: standIn.server,
    issuer: standIn.issuer,
    file,
    openUrl: fallbackOpened.resolve,
  })
  await fetch(await fallbackOpened.promise)
  assert.equal(await fallbackSignIn, standIn.token)
}

// 5. Error flows: access_denied, expired_token, timeout, abort, and secret redaction.
{
  forgetCredential(standIn.server, file)
  standIn.outcome = 'deny'
  const opened = Promise.withResolvers()
  const denied = signIn({ server: standIn.server, issuer: standIn.issuer, file, openUrl: opened.resolve })
  denied.catch(() => {})
  await fetch(await opened.promise)
  const deniedErr = await denied.catch((e) => e)
  assert.match(deniedErr.message, /denied/i)
  assert.doesNotMatch(deniedErr.message, /dev_/, 'device_code must never leak into error messages')
  assert.equal(softmaxCredential(standIn.server, file), null)

  standIn.outcome = 'expire'
  const openedExpire = Promise.withResolvers()
  const expired = signIn({ server: standIn.server, issuer: standIn.issuer, file, openUrl: openedExpire.resolve })
  expired.catch(() => {})
  await fetch(await openedExpire.promise)
  await assert.rejects(expired, /expired/i)
  standIn.outcome = 'approve'

  await assert.rejects(
    signIn({ server: standIn.server, issuer: standIn.issuer, file, timeoutMs: 30, openUrl: () => {} }),
    /timed out/
  )

  const stop = new AbortController()
  const abandoned = signIn({
    server: standIn.server,
    issuer: standIn.issuer,
    file,
    signal: stop.signal,
    openUrl: () => {},
  })
  stop.abort(new Error('closed the window'))
  await assert.rejects(abandoned, /closed the window/)

  // Non-HTTPS non-loopback issuer and query/fragment issuers are refused.
  await assert.rejects(
    signIn({ server: standIn.server, issuer: 'http://identity.example.com', file, openUrl: () => {} }),
    /HTTPS/
  )
  await assert.rejects(
    signIn({ server: standIn.server, issuer: 'https://identity.example.com?tenant=demo', file, openUrl: () => {} }),
    /query or fragment/
  )
}

// 6. Backwards compatibility with pre-existing legacy cached tokens & SoftmaxAccount auto-refresh.
{
  standIn.seen.length = 0
  saveCredential(standIn.token, standIn.server, file)
  assert.equal(readOAuthSession(standIn.server, file), null)
  assert.equal(await getValidCredential({ server: standIn.server, file }), standIn.token)

  forgetCredential(standIn.server, file)
  const account = new SoftmaxAccount({ server: standIn.server + '/', issuer: standIn.issuer, file })
  assert.equal(account.server, standIn.server)
  assert.equal(account.token(), null)
  await assert.rejects(account.relayUrl(), /Not signed in/)

  let opens = 0
  const open = (url) => {
    opens += 1
    void fetch(url)
  }
  const [first, second] = await Promise.all([account.signIn(open), account.signIn(open)])
  assert.deepEqual([first, second, opens], [standIn.token, standIn.token, 1])
  assert.equal(account.token(), standIn.token)

  // Expire the saved access token; account.relayUrl() automatically refreshes via account.fetch()!
  const beforeExpiry = readOAuthSession(standIn.server, file)
  saveOAuthSession({ ...beforeExpiry, expiresAt: Math.floor(Date.now() / 1000) - 60 }, standIn.server, file)
  assert.deepEqual(await account.relayUrl(), {
    workspaceId: STAND_IN_WORKSPACE,
    url: `ws://127.0.0.1:${standIn.port}/api/observatory/v2/workspaces/${STAND_IN_WORKSPACE}/aide/2/frontend`,
  })
  assert.equal(standIn.seen.at(-1).authorization, `Bearer ${standIn.token}`)
  assert.notEqual(standIn.token, beforeExpiry.accessToken)

  // Credential is never sent outside account.api.
  for (const elsewhere of [
    'https://softmax.example/api/observatory/whoami',
    `${standIn.site}/device`,
    `${standIn.server}/observatory.evil/x`,
  ])
    await assert.rejects(account.fetch(elsewhere), /Refusing to send the Softmax credential/)
  assert.equal((await account.fetch(`${account.api}/whoami`)).status, 200)

  // SOFTMAX_TOKEN overrides file and is untouched by forget().
  process.env.SOFTMAX_TOKEN = 'from-the-environment'
  assert.equal(account.token(), 'from-the-environment')
  assert.equal(await account.validToken(), 'from-the-environment')
  account.forget()
  assert.equal(account.token(), 'from-the-environment')
  delete process.env.SOFTMAX_TOKEN
  assert.equal(account.token(), null)
}

// 7. The `softmax-sign-in` CLI contract (URL line 1, `Code: ...` line 2, --refresh, --sign-out, bad args).
{
  const cliStandIn = await startSoftmaxStandIn({ interval: 1 })
  const cli = join(dirname(fileURLToPath(import.meta.resolve('@softmax-universe/aide/node'))), 'sign-in-cli.js')
  const cliConfigDir = join(scratch, 'cli')
  const env = {
    ...process.env,
    SOFTMAX_API_URL: cliStandIn.server,
    SOFTMAX_IDENTITY_ISSUER: cliStandIn.issuer,
    SOFTMAX_CONFIG_DIR: cliConfigDir,
  }
  const run = async (...args) => {
    const child = spawn(process.execPath, [cli, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    const lines = []
    const reader = createInterface(child.stdout)
    reader.on('line', (line) => {
      lines.push(line)
      if (lines.length === 1 && line.startsWith('http')) void fetch(line)
    })
    const [code] = await once(child, 'exit')
    return [code, lines]
  }

  writeFileSync(file, '')
  const [code, lines] = await run('--no-browser')
  assert.equal(code, 0)
  assert.ok(lines[0].startsWith(`${cliStandIn.issuer}/device?user_code=`))
  assert.match(lines[1], /^Code: SOFT-\d+$/)
  assert.equal(lines[2], 'Signed in to Softmax.')

  const savedFile = join(cliConfigDir, 'credentials.yaml')
  assert.equal(softmaxCredential(cliStandIn.server, savedFile), cliStandIn.token)
  const savedSession = readOAuthSession(cliStandIn.server, savedFile)
  assert.ok(savedSession?.refreshToken)

  // Expire token and test `--refresh` CLI flag.
  saveOAuthSession({ ...savedSession, expiresAt: Math.floor(Date.now() / 1000) - 60 }, cliStandIn.server, savedFile)
  const [refreshCode, refreshLines] = await run('--refresh')
  assert.equal(refreshCode, 0)
  assert.deepEqual(refreshLines, ['Signed in to Softmax.'])
  assert.equal(softmaxCredential(cliStandIn.server, savedFile), cliStandIn.token)

  // Sign out and verify `--refresh` exits 1 when signed out.
  assert.deepEqual(await run('--sign-out'), [0, ['Signed out of Softmax.']])
  assert.equal(softmaxCredential(cliStandIn.server, savedFile), null)
  const [signedOutRefreshCode] = await run('--refresh')
  assert.equal(signedOutRefreshCode, 1)

  const refused = spawn(process.execPath, [cli, '--elsewhere'], { env, stdio: 'ignore' })
  assert.equal((await once(refused, 'exit'))[0], 2)
  cliStandIn.close()
}

standIn.close()
rmSync(scratch, { recursive: true, force: true })
console.log(
  'PASS node sign-in: credentials, RFC 8628 device code, slow_down, refresh rotation, account, softmax-sign-in'
)
