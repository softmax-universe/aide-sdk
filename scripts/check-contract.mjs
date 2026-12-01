/**
 * Keep the contract the system tests validate against equal to the one softmax.com publishes.
 * AIDE 1.0.0 is pre-release and changes in place, so this is compared on a schedule, not on every pull request.
 * Pass --update to replace the copy; then run both SDKs' tests, which validate their frames against it.
 */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'

const canonical = 'https://softmax.com/docs/static/aide/1.0.0/asyncapi.json'
const copy = new URL('../contract/aide-1.0.0.asyncapi.json', import.meta.url)

const response = await fetch(canonical, { signal: AbortSignal.timeout(30_000) })
assert(response.ok, `Canonical AIDE contract returned HTTP ${response.status}`)
const published = await response.text()
assert.equal(JSON.parse(published).info.version, '1.0.0')

if (process.argv.includes('--update')) {
  writeFileSync(copy, published)
  console.log('Replaced contract/aide-1.0.0.asyncapi.json. Run npm test and the Rust tests against it.')
} else {
  const changed = changedSchemas(JSON.parse(readFileSync(copy, 'utf8')), JSON.parse(published))
  assert(
    changed === undefined,
    `The published AIDE contract changed${changed?.length ? ` (schemas: ${changed.join(', ')})` : ''}. ` +
      'Run `npm run check:contract -- --update`, then both SDKs\' tests.'
  )
  console.log('contract/aide-1.0.0.asyncapi.json matches the published contract.')
}

/** The schemas that differ, an empty list when only something else does, or undefined when nothing does. */
function changedSchemas(held, live) {
  if (isDeepStrictEqual(held, live)) return undefined
  const [before, after] = [held.components.schemas, live.components.schemas]
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter(name => !isDeepStrictEqual(before[name], after[name]))
    .sort()
}
