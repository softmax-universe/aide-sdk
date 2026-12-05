/**
 * The test peer (tests/system/cogent-peer.mjs) as a program a test in another language drives call by call,
 * where the peer's own program runs one fixed script. qt/tests/test_client.cpp uses it for what that script does
 * not reach.
 *
 *   node peer-driver.mjs ['{"token":"test-credential"}']
 *
 * The argument is the options of `startCogentPeer`. It prints `{"port":n}`, then reads one JSON object per line,
 * `{"id", "call", "args"}`, and prints `{"id", "result"}` or `{"id", "error"}` for each: `call` names a member
 * of the peer, which is called with `args` when it is a function and read when it is not. Calls do not wait for
 * one another. It ends when its standard input does.
 */
import { createInterface } from 'node:readline'
import { startCogentPeer } from '../../tests/system/cogent-peer.mjs'

const peer = await startCogentPeer(JSON.parse(process.argv[2] ?? '{}'))
const print = line => console.log(JSON.stringify(line))
print({ port: peer.port })
for await (const line of createInterface({ input: process.stdin })) {
  const { id, call, args = [] } = JSON.parse(line)
  const member = peer[call]
  Promise.resolve()
    .then(() => (typeof member === 'function' ? member.apply(peer, args) : member))
    .then(result => print({ id, result: result ?? null }), error => print({ id, error: error.message }))
}
await peer.close()
