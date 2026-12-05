/**
 * The conventional test app (see README.md beside this file), written with the TypeScript client. Every client's
 * test has one like it: it registers what `testRegistration` in cogent-peer.mjs lists and does what the cogent
 * asks through its actuators. This one is also what `installed-client.mjs` runs against the default script.
 */
export function startTestApp({ connectAide, AideError }, { url, signal, createWebSocket, credential, outbox }) {
  let count = 0
  let clicked = 0
  const integer = { type: 'integer' }
  const aide = connectAide({
    prepareUrl: () => url,
    // The first connection carries a credential the peer does not take; the ones after it carry the right one.
    credential: credential ?? (asked => () => (asked++ ? 'test-credential' : 'wrong-credential'))(0),
    app: { id: 'aide_test_app', name: 'AIDE test app', kind: 'test' },
    coworld: { id: 'cow_test', league: 'league_test' },
    guide: 'A test app. Its sensors and actuators exist to exercise an AIDE 2 client.',
    signal,
    createWebSocket,
    outbox,
  })
  const { chat } = aide

  const counter = aide.sensor({
    name: 'counter',
    description: 'A number the cogent sets with set_counter.',
    value: { type: 'object', properties: { count: integer }, required: ['count'] },
    subscribe: { reports: 'state', minIntervalMs: 100, read: () => ({ count }) },
  })
  const clicks = aide.sensor({
    name: 'clicks',
    description: 'One event for each click the cogent asks for with click.',
    value: { type: 'object', properties: { n: integer }, required: ['n'] },
    subscribe: { reports: 'events', minIntervalMs: 100, buffer: 8 },
  })
  aide.sensor({
    name: 'document',
    description: 'Some lines of a document.',
    pull: {
      args: { type: 'object', properties: { from: { type: 'integer', minimum: 1 }, to: { type: 'integer', minimum: 1 } }, required: ['from', 'to'] },
      read({ from, to } = {}) {
        if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from)
          throw new AideError('invalid', 'from and to must be whole numbers with 1 <= from <= to.')
        return { lines: Array.from({ length: to - from + 1 }, (_, index) => `line ${from + index}`) }
      },
    },
  })
  aide.sensor({
    name: 'board',
    description: 'The size of a board, pushed; one row of it, pulled.',
    subscribe: { reports: 'state', minIntervalMs: 100, read: () => ({ size: 3 }) },
    pull: {
      args: { type: 'object', properties: { row: { type: 'integer', minimum: 1, maximum: 3 } }, required: ['row'] },
      read({ row } = {}) {
        if (![1, 2, 3].includes(row)) throw new AideError('invalid', 'row must be 1, 2 or 3.')
        return { row, cells: [row, row * 2, row * 3] }
      },
    },
  })
  aide.sensor({
    name: 'chat_seen',
    description: 'The chat as this app has it.',
    pull: {
      read: () => ({
        messages: chat.messages.map(({ seq, role, text, asks }) => ({ seq, role, text, ...(asks === true && { asks }) })),
        busy: chat.state.busy,
        activity: chat.state.activity ?? null,
      }),
    },
  })

  aide.actuator({ name: 'echo', description: 'Returns its arguments.', run: args => args })
  aide.actuator({
    name: 'refuse',
    description: 'Refuses with the kind asked for.',
    args: { type: 'object', properties: { kind: { enum: ['invalid', 'failed', 'forbidden', 'busy', 'not_found'] } }, required: ['kind'] },
    run({ kind }) {
      throw new AideError(kind, `Refused as ${kind}.`, kind === 'busy' ? { retry_after_ms: 500 } : undefined)
    },
  })
  aide.actuator({
    name: 'set_counter',
    description: 'Sets the counter.',
    args: { type: 'object', properties: { count: integer }, required: ['count'] },
    run(args) {
      count = args.count
      counter.changed()
    },
  })
  aide.actuator({
    name: 'click',
    description: 'Emits clicks.',
    args: { type: 'object', properties: { times: { type: 'integer', minimum: 1 } }, required: ['times'] },
    run({ times }) {
      for (let index = 0; index < times; index++) clicks.emit({ n: ++clicked })
    },
  })
  aide.actuator({
    name: 'say',
    description: 'Sends a chat message as the person.',
    args: { type: 'object', properties: { text: { type: 'string' }, context: { type: 'object' } }, required: ['text'] },
    // Answered at once: the message is delivered, and delivered again, behind the answer.
    run: ({ text, context }) => void chat.send(text, context),
  })
  aide.actuator({ name: 'cancel', description: "Cancels the cogent's work as the person.", run: () => void chat.cancel().catch(() => {}) })

  // A question from the cogent is answered by the person's next message.
  chat.onMessage(message => {
    if (message.role === 'cogent' && message.asks) void chat.send(`answer: ${message.text}`)
  })
  return aide
}
