// The Node entry's sign-in, shared credential and account against the stand-in Softmax: what the browser is
// sent to, which callback ends the sign-in, what is exchanged and saved, and who the credential is sent to.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import {
  SoftmaxAccount,
  credentialsFile,
  forgetCredential,
  saveCredential,
  savedCredential,
  signIn,
  softmaxCredential,
  softmaxServer,
  withCredential,
} from '@softmax-universe/aide/node'
import { STAND_IN_WORKSPACE, startSoftmaxStandIn } from './softmax-stand-in.mjs'

// Nothing here reads or writes the real credentials file, whatever the environment the tests were started in.
const scratch = mkdtempSync(join(tmpdir(), 'aide-sign-in-'))
delete process.env.SOFTMAX_TOKEN
delete process.env.SOFTMAX_API_URL
process.env.SOFTMAX_CONFIG_DIR = join(scratch, 'unused')
assert.equal(softmaxServer(), 'https://softmax.com/api')
assert.equal(credentialsFile(), join(scratch, 'unused', 'credentials.yaml'))

// The file as the `softmax` command writes it.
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

// A first credential, in a file that does not exist yet and in one the command left empty.
const FIRST = "tokens:\n  'https://softmax.com/api': 'new'\n"
assert.equal(withCredential('', 'https://softmax.com/api', 'new'), FIRST)
assert.equal(
  withCredential('player_sessions: {}\ntokens: {}\n', 'https://softmax.com/api', 'new'),
  'player_sessions: {}\n' + FIRST
)
// The same credential again changes nothing, the server's player sessions included.
assert.equal(withCredential(SAVED, 'https://softmax.com/api', 'the-credential'), SAVED)
// Another credential replaces the old one and drops the sessions that belonged to it, and only those.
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
// Forgetting the last credential leaves mappings the command can still read.
const one = withCredential(withCredential('', 'https://softmax.com/api', 'new'), 'http://localhost:3102/api', 'local')
const none = withCredential(withCredential(one, 'https://softmax.com/api', null), 'http://localhost:3102/api', null)
assert.equal(none, 'tokens: {}\n')
assert.equal(
  withCredential(SAVED.replace(/ {2}http:\/\/localhost[^]*?cache: \{\}\n/, ''), 'https://softmax.com/api', null).split(
    '\n'
  )[0],
  'player_sessions: {}'
)
// What is not the command's block YAML is refused, not rewritten; so is text that could not be one value.
assert.throws(() => withCredential('tokens: {a: b}\n', 'https://softmax.com/api', 'new'), /cannot edit/)
assert.throws(() => withCredential('', 'https://softmax.com/api', "it's"), /quotes or control/)
assert.throws(() => withCredential('', 'https://softmax.com/api', 'two\nlines'), /quotes or control/)

const standIn = await startSoftmaxStandIn()
const file = join(scratch, 'softmax', 'credentials.yaml')
const callbackOf = (url) => {
  const page = new URL(url)
  assert.equal(page.origin + page.pathname, `${standIn.site}/cli-auth`)
  const callback = new URL(page.searchParams.get('callback'))
  assert.equal(callback.hostname, '127.0.0.1')
  assert.equal(callback.pathname, '/callback')
  assert.equal(callback.searchParams.get('delivery'), 'redirect')
  assert.ok(callback.searchParams.get('state').length >= 32, 'the state is long enough not to be guessed')
  return callback
}
/** A sign-in begun, and the address its browser was sent to. */
const begin = (options) => {
  const opened = Promise.withResolvers()
  const signedIn = signIn({ server: standIn.server, file, ...options, openUrl: opened.resolve })
  signedIn.catch(() => {})
  return [signedIn, opened.promise]
}

{
  // The browser, with another page guessing at the port first.
  const [signedIn, opening] = begin({ app: 'Chromia' })
  const opened = await opening
  const callback = callbackOf(opened)
  const guess = `http://127.0.0.1:${callback.port}/callback?state=guess&code=forged`
  assert.equal((await fetch(guess)).status, 404)
  assert.equal(
    (await fetch(`http://127.0.0.1:${callback.port}/callback?state=${callback.searchParams.get('state')}`)).status,
    404
  )
  assert.equal((await fetch(callback, { method: 'OPTIONS' })).status, 204)
  assert.equal((await fetch(`http://127.0.0.1:${callback.port}/favicon.ico`)).status, 404)
  const page = await (await fetch(opened)).text()
  assert.match(page, /Signed in to Softmax/)
  assert.match(page, /return to Chromia/)
  assert.equal(await signedIn, standIn.token)
  // Only the real code was exchanged, once, and without any credential.
  assert.deepEqual(
    standIn.seen.map(({ call, authorization }) => [call, authorization]),
    [['POST /credentials/auth-codes/exchange', null]]
  )
  // It is saved where every client reads it, for this account alone to read.
  assert.equal(softmaxCredential(standIn.server, file), standIn.token)
  assert.equal(readFileSync(file, 'utf8'), `tokens:\n  '${standIn.server}': '${standIn.token}'\n`)
  if (process.platform !== 'win32') {
    assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.equal(statSync(dirname(file)).mode & 0o777, 0o700)
  }
  // The listener is gone: one sign-in, one callback.
  await assert.rejects(fetch(guess))
}

{
  // A code Softmax no longer takes fails the sign-in, tells the browser, and saves nothing.
  standIn.spent = true
  forgetCredential(standIn.server, file)
  const [signedIn, opening] = begin()
  assert.match(await (await fetch(await opening)).text(), /Sign-in failed/)
  await assert.rejects(signedIn, /already used or has expired/)
  assert.equal(softmaxCredential(standIn.server, file), null)
  assert.equal(readFileSync(file, 'utf8'), 'tokens: {}\n')
  standIn.spent = false
}

{
  // Nobody finishing in the browser ends it too, as does the caller giving up.
  let opened
  await assert.rejects(
    signIn({ server: standIn.server, file, timeoutMs: 50, openUrl: (url) => (opened = url) }),
    /timed out/
  )
  await assert.rejects(fetch(callbackOf(opened)))
  const stop = new AbortController()
  const abandoned = signIn({ server: standIn.server, file, signal: stop.signal, openUrl: () => {} })
  stop.abort(new Error('closed the window'))
  await assert.rejects(abandoned, /closed the window/)
}

{
  // The account: signed out, signed in through the browser, its workspace, and signed out again.
  standIn.seen.length = 0
  const account = new SoftmaxAccount({ server: standIn.server + '/', file })
  assert.equal(account.server, standIn.server)
  assert.equal(account.token(), null)
  await assert.rejects(account.relayUrl(), /Not signed in/)
  let opens = 0
  const open = (url) => (opens++, void fetch(url))
  // A second sign-in while one runs joins it.
  const [first, second] = await Promise.all([account.signIn(open), account.signIn(open)])
  assert.deepEqual([first, second, opens], [standIn.token, standIn.token, 1])
  assert.equal(account.token(), standIn.token)
  assert.deepEqual(await account.relayUrl(), {
    workspaceId: STAND_IN_WORKSPACE,
    url: `ws://127.0.0.1:${standIn.port}/api/observatory/v2/workspaces/${STAND_IN_WORKSPACE}/aide/2/frontend`,
  })
  assert.deepEqual(standIn.seen.at(-1), {
    call: 'GET /v2/hermes',
    authorization: `Bearer ${standIn.token}`,
    body: null,
  })
  // The credential goes to the API and nowhere else, not even elsewhere on the same host.
  for (const elsewhere of [
    'https://softmax.example/api/observatory/whoami',
    `${standIn.site}/cli-auth`,
    `${standIn.server}/observatory.evil/x`,
  ])
    await assert.rejects(account.fetch(elsewhere), /Refusing to send the Softmax credential/)
  assert.equal((await account.fetch(`${account.api}/whoami`)).status, 200)
  // A credential saved by another client, or by `softmax login`, is this account's too.
  saveCredential('saved-elsewhere', standIn.server, file)
  assert.equal(account.token(), 'saved-elsewhere')
  // SOFTMAX_TOKEN comes before the saved one, and signing out does not remove it.
  process.env.SOFTMAX_TOKEN = 'from-the-environment'
  assert.equal(account.token(), 'from-the-environment')
  account.forget()
  assert.equal(account.token(), 'from-the-environment')
  delete process.env.SOFTMAX_TOKEN
  assert.equal(account.token(), null)
}

{
  // The `softmax-sign-in` program, as a Nim or Qt program runs it: the address on its first line, the
  // credential in the configured directory, and exit 0.
  const cli = join(dirname(fileURLToPath(import.meta.resolve('@softmax-universe/aide/node'))), 'sign-in-cli.js')
  const env = { ...process.env, SOFTMAX_API_URL: standIn.server, SOFTMAX_CONFIG_DIR: join(scratch, 'cli') }
  const run = async (...args) => {
    const child = spawn(process.execPath, [cli, ...args], { env, stdio: ['ignore', 'pipe', 'inherit'] })
    const lines = createInterface(child.stdout)
    const [first] = await once(lines, 'line')
    if (first.startsWith('http')) void fetch(first)
    const [code] = await once(child, 'exit')
    return [code, first]
  }
  writeFileSync(file, '')
  const [code, first] = await run('--no-browser')
  assert.equal(code, 0)
  callbackOf(first)
  const saved = join(scratch, 'cli', 'credentials.yaml')
  assert.equal(softmaxCredential(standIn.server, saved), standIn.token)
  assert.deepEqual(await run('--sign-out'), [0, 'Signed out of Softmax.'])
  assert.equal(softmaxCredential(standIn.server, saved), null)
  const refused = spawn(process.execPath, [cli, '--elsewhere'], { env, stdio: 'ignore' })
  assert.deepEqual((await once(refused, 'exit'))[0], 2)
}

standIn.close()
rmSync(scratch, { recursive: true, force: true })
console.log('PASS node sign-in: the credentials file, the loopback callback, the account, softmax-sign-in')
