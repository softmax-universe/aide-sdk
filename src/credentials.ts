// The credential every Softmax client on this machine shares: `SOFTMAX_TOKEN`, or the one saved for a server in
// the file the `softmax login` command writes. Node only.
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const DEFAULT_SERVER = 'https://softmax.com/api'

/** The API server the `softmax` command talks to: `SOFTMAX_API_URL`, or softmax.com. */
export function softmaxServer(): string {
  return (process.env.SOFTMAX_API_URL || DEFAULT_SERVER).replace(/\/+$/, '')
}

/** The file `softmax login` saves credentials in: `credentials.yaml` in `SOFTMAX_CONFIG_DIR`, or in `~/.softmax`. */
export function credentialsFile(): string {
  return join(process.env.SOFTMAX_CONFIG_DIR || join(homedir(), '.softmax'), 'credentials.yaml')
}

function unquoted(text: string): string {
  const trimmed = text.trim()
  const quoted = trimmed.length >= 2 && trimmed[0] === trimmed.at(-1) && (trimmed[0] === "'" || trimmed[0] === '"')
  return quoted ? trimmed.slice(1, -1) : trimmed
}

const indentOf = (line: string) => line.length - line.trimStart().length
const isBlank = (line: string) => line.trim() === '' || line.trim().startsWith('#')
const isTop = (line: string) => !isBlank(line) && indentOf(line) === 0

/** The key of a `key: value` or `key:` line. */
function keyOf(line: string): string {
  const trimmed = line.trim()
  const separator = trimmed.indexOf(': ')
  if (separator > 0) return unquoted(trimmed.slice(0, separator))
  return trimmed.endsWith(':') ? unquoted(trimmed.slice(0, -1)) : ''
}

/** The account credential for `server` in the text of the credentials file, or null when it holds none. */
export function savedCredential(credentials: string, server: string): string | null {
  let inTokens = false
  for (const line of credentials.split(/\r?\n/)) {
    if (isBlank(line)) continue
    if (indentOf(line) === 0) {
      inTokens = line.trim() === 'tokens:'
      continue
    }
    const separator = line.indexOf(': ')
    if (inTokens && separator > 0 && unquoted(line.slice(0, separator)) === server)
      return unquoted(line.slice(separator + 2)) || null
  }
  return null
}

/**
 * Replaces what the top-level mapping `name` holds for `server` with `value`, or removes it when `value` is null.
 * The file is the block YAML the `softmax` command writes; anything else under `name` is refused, not guessed at.
 */
function setEntry(lines: string[], name: string, server: string, value: string | null) {
  const start = lines.findIndex((line) => isTop(line) && keyOf(line) === name)
  if (start < 0) {
    if (value !== null) lines.push(`${name}:`, `  '${server}': '${value}'`)
    return
  }
  const rest = lines[start]
    .trim()
    .slice(lines[start].trim().indexOf(':') + 1)
    .trim()
  if (rest !== '' && rest !== '{}')
    throw new Error(`The Softmax credentials file has a "${name}" this client cannot edit.`)
  let end = lines.findIndex((line, at) => at > start && isTop(line))
  if (end < 0) end = lines.length
  const first = lines.slice(start + 1, end).find((line) => !isBlank(line))
  const indent = first ? indentOf(first) : 2
  for (let at = start + 1; at < end; at++) {
    if (isBlank(lines[at]) || indentOf(lines[at]) !== indent || keyOf(lines[at]) !== server) continue
    // The entry, and whatever is nested under it.
    let after = at + 1
    while (after < end && (isBlank(lines[after]) || indentOf(lines[after]) > indent)) after++
    lines.splice(at, after - at)
    end -= after - at
    at--
  }
  if (value !== null) {
    lines.splice(start + 1, 0, `${' '.repeat(indent)}'${server}': '${value}'`)
    end++
  }
  // A mapping left without entries has to say so: a bare `name:` would read as null.
  lines[start] = lines.slice(start + 1, end).some((line) => !isBlank(line)) ? `${name}:` : `${name}: {}`
}

/**
 * The text of the credentials file with `token` saved for `server`, or with the server's credential removed when
 * `token` is null. As the `softmax` command does, it drops the server's player sessions when the credential
 * changes, since they belonged to the old one.
 */
export function withCredential(credentials: string, server: string, token: string | null): string {
  for (const text of [server, token ?? ''])
    if (/['\u0000-\u001f\u007f]/.test(text))
      throw new Error('A Softmax server or credential cannot hold quotes or control characters.')
  if (savedCredential(credentials, server) === token) return credentials
  const lines = credentials.split(/\r?\n/)
  while (lines.length && lines.at(-1)!.trim() === '') lines.pop()
  setEntry(lines, 'player_sessions', server, null)
  setEntry(lines, 'tokens', server, token)
  return lines.join('\n') + '\n'
}

function read(file: string): string {
  try {
    return readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  }
}

function write(file: string, server: string, token: string | null) {
  const before = read(file)
  const after = withCredential(before, server, token)
  if (after === before) return
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  // Whole or not at all, and never readable by another account on the way.
  const temporary = join(dirname(file), `.credentials-${randomBytes(6).toString('hex')}`)
  try {
    writeFileSync(temporary, after, { mode: 0o600, flag: 'wx' })
    renameSync(temporary, file)
  } finally {
    rmSync(temporary, { force: true })
  }
}

/**
 * The credential to act as the person: `SOFTMAX_TOKEN` when set, else the one saved for `server` by a sign-in
 * here, in another client, or by `softmax login`. Null when there is neither.
 */
export function softmaxCredential(server = softmaxServer(), file = credentialsFile()): string | null {
  return process.env.SOFTMAX_TOKEN || savedCredential(read(file), server)
}

/** Saves `token` as the credential for `server`, for every Softmax client on this machine. */
export function saveCredential(token: string, server = softmaxServer(), file = credentialsFile()) {
  write(file, server, token)
}

/** Removes the credential saved for `server`. `SOFTMAX_TOKEN`, when set, is not this function's to remove. */
export function forgetCredential(server = softmaxServer(), file = credentialsFile()) {
  write(file, server, null)
}
