/**
 * What the peer's default script does not reach, for `test_link_scenarios.nim`: the test peer driven as a module
 * against the Nim test app. Prints `{"port":n}` once the peer listens and one report line, `{ ok, steps }`, when
 * the scenarios have ended. The app is driven through its actuators and read through its sensors, as in the
 * default script, so everything asserted here is asserted on the wire.
 */
import { setTimeout as sleep } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { startCogentPeer } from '../../tests/system/cogent-peer.mjs'

const peer = await startCogentPeer({ maxMessageBytes: 16384 })
// The thread has a past before the app first joins it.
for (const text of ['one', 'two', 'three', 'four', 'five']) peer.say(text)
console.log(JSON.stringify({ port: peer.port }))

const show = value => JSON.stringify(value)
const check = (condition, message) => {
  if (!condition) throw new Error(message)
}
const expectResult = (answer, result, what) =>
  check(isDeepStrictEqual(answer.result, result), `${what} answered ${show(answer.error ?? answer.result)}, not ${show(result)}`)
const hellos = from => peer.received.slice(from).filter(entry => entry.frame.method === 'hello')
const sensorsOf = hello => hello.frame.params.sensors.map(sensor => sensor.name)
/** Pulls `sensor` until its value is what `expected` says. */
const reads = async (sensor, expected, what) => {
  let last
  try {
    return await peer.until(async () => {
      last = await peer.pull(sensor)
      return last.result && expected(last.result.value) && last.result.value
    }, { what })
  } catch (error) {
    throw new Error(`${error.message} ${sensor} last answered ${show(last?.error ?? last?.result)}`)
  }
}
const link = (expected, what) => reads('link_seen', expected, what)

let first
let mark
const steps = {
  async recent_history() {
    await peer.bound()
    first = await peer.hello()
    const history = await peer.waitFor(frame => frame.method === 'chat.history', { what: 'chat.history after the hello' })
    check(history.frame.params.after_seq === 3, `a link that reads the newest two of five asked after_seq ${history.frame.params.after_seq}`)
    await reads('chat_seen', value => isDeepStrictEqual(value.messages.map(message => message.seq), [4, 5]), 'the newest two messages')
  },
  async registration_change() {
    expectResult(await peer.subscribe('counter', 100), { interval_ms: 100 }, 'subscribe counter')
    await peer.sense('counter')
    mark = peer.mark()
    expectResult(await peer.act('add_sensors', { names: ['extra_a', 'extra_b'] }), {}, 'act add_sensors')
    const again = await peer.hello({ from: mark })
    check(['extra_a', 'extra_b'].every(name => sensorsOf(again).includes(name)), `the hello lists ${show(sensorsOf(again))}`)
    check(again.frame.id !== first.frame.id, 'a hello that says something new kept the id of the one before')
    await peer.waitFor(frame => frame.method === 'chat.history', { from: mark, what: 'chat.history after the new hello' })
    await sleep(200)
    check(hellos(mark).length === 1, `two sensors added in one frame made ${hellos(mark).length} hellos`)
    // The subscription made before the registration changed is still there, and still counting.
    expectResult(await peer.act('set_counter', { count: 5 }), {}, 'act set_counter')
    const push = await peer.sense('counter')
    check(isDeepStrictEqual(push.frame.params, { sensor: 'counter', seq: 2, value: { count: 5 } }), `counter pushed ${show(push.frame.params)}`)
    // After checking idle frames, extra_b removes extra_a from inside its read callback.
    expectResult(await peer.subscribe('extra_a', 60000), { interval_ms: 60000 }, 'subscribe extra_a')
    check(isDeepStrictEqual((await peer.sense('extra_a')).frame.params.value, { name: 'extra_a' }), 'extra_a was not pushed')
    expectResult(await peer.subscribe('extra_b', 100), { interval_ms: 100 }, 'subscribe extra_b')
    await peer.sense('extra_b')
    mark = peer.mark()
    peer.say('Check subscribed frames.')
    const third = await peer.hello({ from: mark })
    check(!sensorsOf(third).includes('extra_a') && sensorsOf(third).includes('extra_b'), `the hello lists ${show(sensorsOf(third))}`)
    check((await peer.subscribe('extra_a', 100)).error?.data?.code === 'not_found', 'a removed sensor can still be subscribed to')
  },
  async registration_change_while_away() {
    peer.setPresent(false)
    mark = peer.mark()
    expectResult(await peer.act('add_sensors', { names: ['late'] }), {}, 'act add_sensors')
    await sleep(400)
    check(hellos(mark).length === 0, 'a registration change sent a hello to a workspace with no cogent, which wakes it')
    peer.setPresent(true)
    const hello = await peer.hello({ from: mark, timeoutMs: 1500 })
    check(sensorsOf(hello).includes('late'), `the hello after the cogent returned lists ${show(sensorsOf(hello))}`)
    await link(value => value.ready, 'the link to be ready')
  },
  async oversized_event_and_split_batch() {
    expectResult(await peer.subscribe('payloads', 0), { interval_ms: 0 }, 'subscribe payloads')
    peer.say('Send sized events.')
    await peer.until(() => peer.senses('payloads').some(push => push.frame.params.events.includes('tail')),
      { what: 'the last event after the oversized one' })
    const batches = peer.senses('payloads').map(push => push.frame.params)
    check(batches.length >= 2, 'two 9 KiB events cannot fit in one frame')
    check(isDeepStrictEqual(batches.flatMap(batch => batch.events), ['a'.repeat(9216), 'b'.repeat(9216), 'tail']),
      'valid events were lost, reordered, or corrupted')
    batches.forEach((batch, i) => {
      check(batch.seq === i + 1, 'a failed encode consumed a sequence number')
      check(batch.dropped === (i === 0 ? 1 : 0), 'the oversized event must be reported exactly once')
    })
  },
  async send_while_starting() {
    peer.setPresent(false)
    mark = peer.mark()
    expectResult(await peer.act('say', { text: 'Wake up' }), {}, 'act say')
    const refused = await peer.waitFor((frame, entry) => frame.method === 'chat.send' && entry.refused === 'starting', { from: mark, what: 'the chat.send' })
    const waiting = await link(value => value.workspace === 'starting', 'the link to say the workspace is starting')
    check(isDeepStrictEqual(waiting.pending, ['Wake up']) && !waiting.ready, `the link shows ${show(waiting)}`)
    await sleep(300)
    const turn = peer.mark()
    peer.setPresent(true)
    // The relay said to wait 2000 ms: the cogent's arrival cuts that short, and the message follows the hello.
    const hello = await peer.hello({ from: turn, timeoutMs: 1500 })
    const taken = await peer.waitFor((frame, entry) => frame.method === 'chat.send' && !entry.refused, { from: turn, timeoutMs: 1500, what: 'the chat.send again' })
    check(isDeepStrictEqual(taken.frame, refused.frame), 'the retry changed the request')
    check(peer.received.indexOf(taken) > peer.received.indexOf(hello), 'the message went before the hello')
    await link(value => value.ready && value.workspace === null && value.pending.length === 0, 'the message to be taken')
    await reads('chat_seen', value => value.messages.at(-1)?.text === 'Wake up', 'the message in the chat')
  },
  async send_to_a_paused_workspace() {
    const effects = peer.state.effects
    peer.setPresent(false, { as: 'paused' })
    expectResult(await peer.act('say', { text: 'Lost' }), {}, 'act say')
    const paused = await link(value => value.failed.length === 1, 'the message to fail')
    check(isDeepStrictEqual(paused.failed, [{ text: 'Lost', kind: 'paused' }]) && paused.pending.length === 0, `the link shows ${show(paused)}`)
    check(paused.workspace === 'paused' && paused.status.includes('paused'), `the link shows ${show(paused)}`)
    check(peer.state.effects === effects, 'the cogent took a message sent to a paused workspace')
    mark = peer.mark()
    peer.setPresent(true)
    await peer.hello({ from: mark })
    await link(value => value.ready && value.workspace === null, 'the link to be ready again')
  },
  async send_too_large() {
    const connections = peer.connections.length
    expectResult(await peer.act('say', { text: 'x'.repeat(20000) }), {}, 'act say')
    const failed = await link(value => value.failed.length === 2, 'the message to fail')
    check(failed.failed[1].kind === 'too_large', `the link shows ${show(failed.failed[1].kind)}`)
    expectResult(await peer.act('echo', { still: 'here' }), { result: { still: 'here' } }, 'act echo after the refused message')
    check(peer.connections.length === connections, 'the connection did not survive a message over the limit')
  },
  async hello_refused_for_good() {
    peer.refuseNext('forbidden', { method: 'hello' })
    mark = peer.mark()
    peer.closeApp()
    await peer.bound({ timeoutMs: 15_000 })
    await peer.waitFor((frame, entry) => frame.method === 'hello' && entry.refused === 'forbidden', { from: mark, what: 'the refused hello' })
    const refused = await link(value => value.error === 'forbidden', 'the link to say why it is not ready')
    check(!refused.ready, 'a link whose hello was refused says it is ready')
    await sleep(300)
    check(hellos(mark).length === 1, 'a hello refused as forbidden was sent again')
    // The cogent's return is a new start.
    peer.setPresent(false)
    peer.setPresent(true)
    await link(value => value.ready && value.error === null, 'the link to be ready after the cogent returned')
  },
  async chat_error() {
    peer.setChatState({ busy: false, error: { code: 'inference_unavailable', message: 'No budget left.', until: '2026-12-05T00:00:00Z' } })
    const told = await link(value => value.chat.error === 'inference_unavailable', 'the chat to show the error')
    check(told.chat.until === '2026-12-05T00:00:00Z' && told.chat.busy === false, `the chat shows ${show(told.chat)}`)
  },
  async hello_result_episode() {
    // Omitted episode (0.6.0 backwards compatibility).
    const initial = await link(value => value.ready && value.episode === null, 'initial hello without episode')
    check(initial.episode === null, `expected null episode, got ${show(initial.episode)}`)

    // Valid episode with otelTraceId (and ignored unknown field).
    const withOtel = {
      appId: 'light-vs-dark',
      traceId: 'trc_nim_1',
      otelTraceId: '0123456789abcdef0123456789abcdef',
    }
    peer.setHelloEpisode({ ...withOtel, extra: 42 })
    mark = peer.mark()
    peer.replaceCogent()
    await peer.hello({ from: mark })
    const seenFull = await link(value => isDeepStrictEqual(value.episode, withOtel), 'episode with otelTraceId')
    check(seenFull.ready, 'link should be ready')

    // Valid episode without otelTraceId.
    const withoutOtel = { appId: 'light-vs-dark', traceId: 'trc_nim_2' }
    peer.setHelloEpisode(withoutOtel)
    mark = peer.mark()
    peer.replaceCogent()
    await peer.hello({ from: mark })
    await link(value => isDeepStrictEqual(value.episode, withoutOtel), 'episode without otelTraceId')

    // Valid episode with otelTraceId: null and non-White_Space U+FEFF.
    peer.setHelloEpisode({ appId: 'light\ufeffdark', traceId: 'trc_nim_3', otelTraceId: null })
    mark = peer.mark()
    peer.replaceCogent()
    await peer.hello({ from: mark })
    await link(value => isDeepStrictEqual(value.episode, { appId: 'light\ufeffdark', traceId: 'trc_nim_3' }), 'episode with null otelTraceId')

    // Malformed episodes are ignored without breaking hello.
    for (const bad of [
      'string',
      null,
      { appId: '', traceId: 'trc_bad' },
      { appId: ' light-vs-dark', traceId: 'trc_bad' },
      { appId: 'light vs dark', traceId: 'trc_bad' },
      { appId: 'light-vs-dark\n', traceId: 'trc_bad' },
      { appId: 'light-vs-dark\u007f', traceId: 'trc_bad' },
      { appId: 'light\u00a0dark', traceId: 'trc_bad' },
      { appId: 'light-vs-dark', traceId: '   ' },
      { appId: 'light-vs-dark', traceId: 'trc_bad ' },
      { appId: 'light-vs-dark', traceId: 'trc bad' },
      { appId: 'light-vs-dark', traceId: 'trc\tbad' },
      { appId: 'light-vs-dark', traceId: 'trc_bad', otelTraceId: '00000000000000000000000000000000' },
      { appId: 'light-vs-dark', traceId: 'trc_bad', otelTraceId: '0123456789ABCDEF0123456789ABCDEF' },
      { appId: 'light-vs-dark', traceId: 'trc_bad', otelTraceId: 'short' },
      { appId: 'light-vs-dark', traceId: 'trc_bad', otelTraceId: 123 },
    ]) {
      peer.setHelloEpisode(bad)
      mark = peer.mark()
      peer.replaceCogent()
      await peer.hello({ from: mark })
      await link(value => value.ready && value.episode === null, `malformed episode ${show(bad)} ignored`)
    }

    // Restored episode is cleared on presence false and on disconnect/reconnect without episode.
    peer.setHelloEpisode(withOtel)
    mark = peer.mark()
    peer.replaceCogent()
    await peer.hello({ from: mark })
    await link(value => isDeepStrictEqual(value.episode, withOtel), 'episode restored')

    peer.setPresent(false)
    await link(value => !value.present && value.episode === null, 'episode cleared on presence false')
    peer.setPresent(true)
    await link(value => value.ready && isDeepStrictEqual(value.episode, withOtel), 'episode restored on presence true')

    peer.setHelloEpisode(undefined)
    mark = peer.mark()
    peer.closeApp()
    await peer.bound({ timeoutMs: 15_000 })
    await peer.hello({ from: mark })
    await link(value => value.ready && value.episode === null, 'episode cleared on reconnect without episode')
  },
}

const report = { ok: true, steps: [] }
for (const [name, run] of Object.entries(steps)) {
  try {
    await run()
    report.steps.push({ name, ok: true })
  } catch (error) {
    report.ok = false
    report.steps.push({ name, ok: false, error: error.message })
  }
}
await peer.close()
process.stdout.write(JSON.stringify(report) + '\n', () => process.exit(report.ok ? 0 : 1))
