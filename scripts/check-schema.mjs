/** Keep the shipped TypeScript message contract equal to its runtime schema. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const temporary = mkdtempSync(join(tmpdir(), 'aide-types-'))
try {
  const generated = join(temporary, 'agent-contract.d.ts')
  execFileSync('node_modules/.bin/openapi-typescript', [
    'src/generated/agent-contract.json', '--default-non-nullable', 'false', '-o', generated,
  ], { stdio: ['ignore', 2, 2] })
  execFileSync('node_modules/.bin/oxfmt', ['--config', resolve('.oxfmtrc.json'), '--write', generated], { stdio: ['ignore', 2, 2] })
  assert.equal(readFileSync('src/generated/agent-contract.d.ts', 'utf8'), readFileSync(generated, 'utf8'),
    'Regenerate the message declaration from src/generated/agent-contract.json')
} finally {
  rmSync(temporary, { recursive: true })
}
