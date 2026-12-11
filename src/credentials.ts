// The credential every Softmax client on this machine shares: `SOFTMAX_TOKEN`, or the one saved for a server in
// the file the `softmax login` command writes. Node only.
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const DEFAULT_SERVER = 'https://softmax.com/api'
export const DEFAULT_IDENTITY_ISSUER = 'https://identity.softmax.com'
export const DEFAULT_CLIENT_ID = 'softmax-cli'
export const DEFAULT_RESOURCE = 'https://softmax.com/api'
export const DEFAULT_SCOPES = 'openid profile email offline_access softmax:account cogents:converse'

const LOCK_STALE_MS = 60_000
const LOCK_HEARTBEAT_MS = 5_000
const LOCK_TIMEOUT_MS = 15_000
const DEFAULT_REFRESH_SKEW_MS = 30_000

export interface SavedOAuthSession {
  accessToken: string
  refreshToken?: string
  /** Unix epoch timestamp in seconds when `accessToken` expires. */
  expiresAt?: number
  issuer: string
  clientId: string
  resource?: string
  scope?: string
}

/** The API server the `softmax` command talks to: `SOFTMAX_API_URL`, or softmax.com. */
export function softmaxServer(): string {
  return (process.env.SOFTMAX_API_URL || DEFAULT_SERVER).replace(/\/+$/, '')
}

/** The identity issuer for interactive sign-in: `SOFTMAX_IDENTITY_ISSUER`, or identity.softmax.com. */
export function softmaxIdentityIssuer(): string {
  return (process.env.SOFTMAX_IDENTITY_ISSUER || DEFAULT_IDENTITY_ISSUER).replace(/\/+$/, '')
}

/** The OAuth public client identifier for interactive sign-in. */
export function softmaxClientId(): string {
  return process.env.SOFTMAX_IDENTITY_CLIENT_ID || DEFAULT_CLIENT_ID
}

/** The OAuth target resource (audience) requested during interactive sign-in. */
export function softmaxResource(): string {
  return (process.env.SOFTMAX_IDENTITY_RESOURCE || DEFAULT_RESOURCE).replace(/\/+$/, '')
}

/** The OAuth scopes requested during interactive sign-in. */
export function softmaxScopes(): string {
  return process.env.SOFTMAX_IDENTITY_SCOPES || DEFAULT_SCOPES
}

/** The file `softmax login` saves credentials in: `credentials.yaml` in `SOFTMAX_CONFIG_DIR`, or in `~/.softmax`. */
export function credentialsFile(): string {
  return join(process.env.SOFTMAX_CONFIG_DIR || join(homedir(), '.softmax'), 'credentials.yaml')
}

/** Strips an unquoted YAML `# ...` comment from `text`. */
function stripYamlComment(text: string): string {
  let quote: "'" | '"' | null = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (quote === "'") {
      if (ch === "'") {
        if (text[i + 1] === "'") {
          i++
        } else {
          quote = null
        }
      }
      continue
    }
    if (quote === '"') {
      if (ch === '\\') {
        i++
      } else if (ch === '"') {
        quote = null
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
    } else if (ch === '#' && (i === 0 || /\s/.test(text[i - 1]!))) {
      return text.slice(0, i).trimEnd()
    }
  }
  return text.trimEnd()
}

function unquoted(text: string): string {
  const trimmed = stripYamlComment(text).trim()
  if (trimmed.length >= 2 && trimmed[0] === "'" && trimmed.at(-1) === "'") {
    return trimmed.slice(1, -1).replace(/''/g, "'")
  }
  if (trimmed.length >= 2 && trimmed[0] === '"' && trimmed.at(-1) === '"') {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function yamlSingleQuoted(text: string): string {
  return `'${text.replace(/'/g, "''")}'`
}

const indentOf = (line: string) => line.length - line.trimStart().length
const isBlank = (line: string) => line.trim() === '' || line.trim().startsWith('#')
const isTop = (line: string) => !isBlank(line) && indentOf(line) === 0

/** Splits a YAML `key: value` or `key:` line respecting single/double quotes and inline comments. */
function splitMappingLine(line: string): { key: string; value: string; hasValue: boolean } | null {
  const cleaned = stripYamlComment(line).trim()
  if (!cleaned) return null
  let quote: "'" | '"' | null = null
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i]!
    if (quote === "'") {
      if (ch === "'") {
        if (cleaned[i + 1] === "'") i++
        else quote = null
      }
      continue
    }
    if (quote === '"') {
      if (ch === '\\') i++
      else if (ch === '"') quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
    } else if (ch === ':' && (i + 1 === cleaned.length || cleaned[i + 1] === ' ')) {
      const key = unquoted(cleaned.slice(0, i))
      if (!key) return null
      const rest = cleaned.slice(i + 1).trim()
      return { key, value: unquoted(rest), hasValue: rest.length > 0 }
    }
  }
  return null
}

/** The key of a `key: value` or `key:` line. */
function keyOf(line: string): string {
  return splitMappingLine(line)?.key ?? ''
}

function assertSafeYamlText(text: string) {
  if (/[\u0000-\u001f\u007f]/.test(text))
    throw new Error('A Softmax server or credential cannot hold control characters.')
}

/** The account credential for `server` in the text of the credentials file, or null when it holds none. */
export function savedCredential(credentials: string, server: string): string | null {
  let inTokens = false
  for (const line of credentials.split(/\r?\n/)) {
    if (isBlank(line)) continue
    if (indentOf(line) === 0) {
      inTokens = keyOf(line) === 'tokens'
      continue
    }
    if (!inTokens) continue
    const entry = splitMappingLine(line)
    if (entry && entry.hasValue && entry.key === server) return entry.value || null
  }
  return null
}

/**
 * The OAuth session saved for `server` in `credentials`, or null when none is saved or when `tokens[server]` was
 * replaced or removed by another tool.
 */
export function savedOAuthSession(credentials: string, server: string): SavedOAuthSession | null {
  const activeToken = savedCredential(credentials, server)
  if (!activeToken) return null

  const lines = credentials.split(/\r?\n/)
  const start = lines.findIndex((line) => isTop(line) && keyOf(line) === 'oauth_sessions')
  if (start < 0) return null

  let end = lines.findIndex((line, at) => at > start && isTop(line))
  if (end < 0) end = lines.length

  const first = lines.slice(start + 1, end).find((line) => !isBlank(line))
  if (!first) return null
  const entryIndent = indentOf(first)

  let blockStart = -1
  for (let at = start + 1; at < end; at++) {
    if (isBlank(lines[at]) || indentOf(lines[at]) !== entryIndent) continue
    const entry = splitMappingLine(lines[at])
    if (entry && entry.key === server && !entry.hasValue) {
      blockStart = at + 1
      break
    }
  }
  if (blockStart < 0) return null

  const fields = new Map<string, string>()
  for (let at = blockStart; at < end; at++) {
    if (isBlank(lines[at])) continue
    if (indentOf(lines[at]) <= entryIndent) break
    const entry = splitMappingLine(lines[at])
    if (entry && entry.hasValue) fields.set(entry.key, entry.value)
  }

  const accessToken = fields.get('access_token')
  const issuer = fields.get('issuer')
  const clientId = fields.get('client_id')
  if (!accessToken || !issuer || !clientId) return null
  if (accessToken !== activeToken) return null

  const session: SavedOAuthSession = { accessToken, issuer, clientId }
  const refreshToken = fields.get('refresh_token')
  if (refreshToken) session.refreshToken = refreshToken
  const rawExpiresAt = fields.get('expires_at')
  if (rawExpiresAt !== undefined) {
    if (/^\d+$/.test(rawExpiresAt)) {
      const parsed = Number(rawExpiresAt)
      session.expiresAt = Number.isSafeInteger(parsed) ? parsed : 0
    } else {
      // Malformed expiry metadata fails safe to expired so the token is refreshed instead of trusted forever.
      session.expiresAt = 0
    }
  }
  const resource = fields.get('resource')
  if (resource) session.resource = resource
  const scope = fields.get('scope')
  if (scope) session.scope = scope
  return session
}

/** Whether `session` is expired or within `skewMs` (30s by default) of expiring. */
export function isSessionExpired(
  session: SavedOAuthSession,
  nowMs = Date.now(),
  skewMs = DEFAULT_REFRESH_SKEW_MS
): boolean {
  if (session.expiresAt === undefined) return false
  return session.expiresAt * 1000 <= nowMs + skewMs
}

/**
 * Replaces what the top-level mapping `name` holds for `server` with `entryLines` (indented relative to the mapping's
 * entry indent), or removes it when `entryLines` is null. The file is the block YAML the `softmax` command writes;
 * anything else under `name` is refused, not guessed at.
 */
function setMappingEntry(lines: string[], name: string, server: string, entryLines: string[] | null) {
  const start = lines.findIndex((line) => isTop(line) && keyOf(line) === name)
  if (start < 0) {
    if (entryLines !== null) lines.push(`${name}:`, ...entryLines.map((line) => `  ${line}`))
    return
  }
  const headerCleaned = stripYamlComment(lines[start]).trim()
  const colonIdx = headerCleaned.indexOf(':')
  const rest = colonIdx >= 0 ? headerCleaned.slice(colonIdx + 1).trim() : ''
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
  if (entryLines !== null) {
    const pad = ' '.repeat(indent)
    lines.splice(start + 1, 0, ...entryLines.map((line) => `${pad}${line}`))
    end += entryLines.length
  }
  // A mapping left without entries has to say so: a bare `name:` would read as null.
  lines[start] = lines.slice(start + 1, end).some((line) => !isBlank(line)) ? `${name}:` : `${name}: {}`
}

function setEntry(lines: string[], name: string, server: string, value: string | null) {
  setMappingEntry(
    lines,
    name,
    server,
    value === null ? null : [`${yamlSingleQuoted(server)}: ${yamlSingleQuoted(value)}`]
  )
}

function oauthSessionLines(server: string, session: SavedOAuthSession): string[] {
  const lines = [`${yamlSingleQuoted(server)}:`, `  access_token: ${yamlSingleQuoted(session.accessToken)}`]
  if (session.refreshToken) lines.push(`  refresh_token: ${yamlSingleQuoted(session.refreshToken)}`)
  if (session.expiresAt !== undefined) lines.push(`  expires_at: ${session.expiresAt}`)
  lines.push(`  issuer: ${yamlSingleQuoted(session.issuer)}`, `  client_id: ${yamlSingleQuoted(session.clientId)}`)
  if (session.resource) lines.push(`  resource: ${yamlSingleQuoted(session.resource)}`)
  if (session.scope) lines.push(`  scope: ${yamlSingleQuoted(session.scope)}`)
  return lines
}

function validateSession(server: string, session: SavedOAuthSession) {
  assertSafeYamlText(server)
  for (const value of [
    session.accessToken,
    session.refreshToken ?? '',
    session.issuer,
    session.clientId,
    session.resource ?? '',
    session.scope ?? '',
  ]) {
    assertSafeYamlText(value)
  }
  if (!session.accessToken || !session.issuer || !session.clientId)
    throw new Error('A Softmax OAuth session requires accessToken, issuer, and clientId.')
  if (session.expiresAt !== undefined && (!Number.isSafeInteger(session.expiresAt) || session.expiresAt < 0))
    throw new Error('A Softmax OAuth session expiresAt must be a non-negative integer.')
}

/**
 * The text of the credentials file with `token` saved for `server`, or with the server's credential removed when
 * `token` is null. As the `softmax` command does, it drops the server's player sessions and any stale OAuth session
 * when the credential changes, since they belonged to the old one.
 */
export function withCredential(credentials: string, server: string, token: string | null): string {
  assertSafeYamlText(server)
  assertSafeYamlText(token ?? '')
  if (savedCredential(credentials, server) === token && savedOAuthSession(credentials, server) === null)
    return credentials
  const lines = credentials.split(/\r?\n/)
  while (lines.length && lines.at(-1)!.trim() === '') lines.pop()
  setEntry(lines, 'player_sessions', server, null)
  setEntry(lines, 'tokens', server, token)
  setMappingEntry(lines, 'oauth_sessions', server, null)
  return lines.join('\n') + '\n'
}

/**
 * The text of the credentials file with `session` saved for `server` (both under `tokens` for cross-client
 * compatibility and under `oauth_sessions` for refresh metadata), or removed when `session` is null.
 */
export function withOAuthSession(
  credentials: string,
  server: string,
  session: SavedOAuthSession | null,
  options: { dropPlayerSessions?: boolean } = {}
): string {
  if (session === null) return withCredential(credentials, server, null)
  validateSession(server, session)
  const lines = credentials.split(/\r?\n/)
  while (lines.length && lines.at(-1)!.trim() === '') lines.pop()
  if (options.dropPlayerSessions !== false) setEntry(lines, 'player_sessions', server, null)
  setEntry(lines, 'tokens', server, session.accessToken)
  setMappingEntry(lines, 'oauth_sessions', server, oauthSessionLines(server, session))
  return lines.join('\n') + '\n'
}

function ensurePrivateDirectory(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stat = lstatSync(dir)
  if (stat.isSymbolicLink() || !stat.isDirectory())
    throw new Error('The Softmax credentials directory must be a real directory, not a symlink.')
  if (process.platform !== 'win32') {
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid())
      throw new Error('The Softmax credentials directory must be owned by you.')
    if ((stat.mode & 0o077) !== 0) chmodSync(dir, 0o700)
  }
}

export function readCredentialsText(file: string): string {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)
  let fd: number
  try {
    fd = openSync(file, flags)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return ''
    if (code === 'ELOOP') throw new Error('The Softmax credentials file must not be a symlink.')
    throw error
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) throw new Error('The Softmax credentials path must be a regular file.')
    return readFileSync(fd, 'utf8')
  } finally {
    closeSync(fd)
  }
}

function writeAtomic(file: string, content: string) {
  const dir = dirname(file)
  ensurePrivateDirectory(dir)
  try {
    const existing = lstatSync(file)
    if (existing.isSymbolicLink() || !existing.isFile())
      throw new Error('The Softmax credentials path must be a regular file, not a symlink.')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  // Whole or not at all, and never readable by another account on the way.
  const temporary = join(dir, `.credentials-${randomBytes(8).toString('hex')}`)
  let fd: number | null = null
  try {
    fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
    if (process.platform !== 'win32') fchmodSync(fd, 0o600)
    writeFileSync(fd, content, 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = null
    renameSync(temporary, file)
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {}
    }
    rmSync(temporary, { force: true })
  }
}

export function writeCredentialUnlocked(file: string, server: string, token: string | null) {
  const before = readCredentialsText(file)
  const after = withCredential(before, server, token)
  if (after === before) return
  writeAtomic(file, after)
}

export function writeOAuthSessionUnlocked(
  file: string,
  server: string,
  session: SavedOAuthSession,
  options: { dropPlayerSessions?: boolean } = {}
) {
  const before = readCredentialsText(file)
  const after = withOAuthSession(before, server, session, options)
  if (after === before) return
  writeAtomic(file, after)
}

function isLockOwnerDead(content: string): boolean {
  const match = /^(\d+)-/.exec(content.trim())
  if (!match) return false
  const pid = Number(match[1])
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

function tryReclaimStaleLock(lockPath: string) {
  let observedContent: string
  let stat: ReturnType<typeof lstatSync>
  try {
    stat = lstatSync(lockPath)
    if (stat.isSymbolicLink()) {
      rmSync(lockPath, { force: true })
      return
    }
    observedContent = readFileSync(lockPath, 'utf8')
  } catch {
    return
  }

  const dead = isLockOwnerDead(observedContent)
  const expired = Date.now() - stat.mtimeMs > LOCK_STALE_MS
  if (!dead && !expired) return

  // Serialize stale reclamation so two reclaimers cannot unlink a newly acquired lock.
  const reclaimPath = `${lockPath}.reclaim`
  const reclaimOwner = `${process.pid}-${randomBytes(8).toString('hex')}`
  let reclaimFd: number
  try {
    reclaimFd = openSync(reclaimPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      try {
        if (Date.now() - lstatSync(reclaimPath).mtimeMs > LOCK_STALE_MS) rmSync(reclaimPath, { force: true })
      } catch {}
    }
    return
  }
  try {
    writeFileSync(reclaimFd, reclaimOwner, 'utf8')
    closeSync(reclaimFd)
    reclaimFd = -1
    const current = readFileSync(lockPath, 'utf8')
    if (current === observedContent) rmSync(lockPath, { force: true })
  } catch {
    if (reclaimFd >= 0) {
      try {
        closeSync(reclaimFd)
      } catch {}
    }
  } finally {
    try {
      if (readFileSync(reclaimPath, 'utf8') === reclaimOwner) rmSync(reclaimPath, { force: true })
    } catch {}
  }
}

function tryAcquireLockOnce(lockPath: string, owner: string): boolean {
  try {
    const fd = openSync(lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
    try {
      if (process.platform !== 'win32') fchmodSync(fd, 0o600)
      writeFileSync(fd, owner, 'utf8')
    } finally {
      closeSync(fd)
    }
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    tryReclaimStaleLock(lockPath)
    return false
  }
}

function releaseLock(lockPath: string, owner: string) {
  try {
    if (readFileSync(lockPath, 'utf8') === owner) rmSync(lockPath, { force: true })
  } catch {}
}

function sleepSync(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function withCredentialsLockSync<T>(file: string, operation: () => T): T {
  const dir = dirname(file)
  ensurePrivateDirectory(dir)
  const lockPath = join(dir, '.credentials.lock')
  const owner = `${process.pid}-${randomBytes(8).toString('hex')}`
  const deadline = Date.now() + LOCK_TIMEOUT_MS

  while (!tryAcquireLockOnce(lockPath, owner)) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for the Softmax credentials lock')
    sleepSync(15 + Math.floor(Math.random() * 20))
  }
  try {
    return operation()
  } finally {
    releaseLock(lockPath, owner)
  }
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason)
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal!.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Serializes cross-process read-refresh-write operations on `file` using an atomic `.credentials.lock` file in the
 * same directory with heartbeat renewal and race-safe stale reclamation.
 */
export async function withCredentialsLock<T>(
  file: string,
  operation: () => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  const dir = dirname(file)
  ensurePrivateDirectory(dir)
  const lockPath = join(dir, '.credentials.lock')
  const owner = `${process.pid}-${randomBytes(8).toString('hex')}`
  const deadline = Date.now() + LOCK_TIMEOUT_MS

  while (true) {
    if (signal?.aborted) throw signal.reason
    if (tryAcquireLockOnce(lockPath, owner)) break
    if (Date.now() >= deadline) throw new Error('Timed out waiting for the Softmax credentials lock')
    await delay(25 + Math.floor(Math.random() * 25), signal)
  }

  const heartbeat = setInterval(() => {
    try {
      if (readFileSync(lockPath, 'utf8') === owner) {
        const now = new Date()
        utimesSync(lockPath, now, now)
      }
    } catch {}
  }, LOCK_HEARTBEAT_MS)
  heartbeat.unref()

  try {
    return await operation()
  } finally {
    clearInterval(heartbeat)
    releaseLock(lockPath, owner)
  }
}

/**
 * The credential to act as the person: `SOFTMAX_TOKEN` when set, else the one saved for `server` by a sign-in
 * here, in another client, or by `softmax login`. Null when there is neither.
 */
export function softmaxCredential(server = softmaxServer(), file = credentialsFile()): string | null {
  return process.env.SOFTMAX_TOKEN || savedCredential(readCredentialsText(file), server)
}

/** The saved OAuth session (with refresh metadata) for `server`, or null if none or overridden by a legacy token. */
export function readOAuthSession(server = softmaxServer(), file = credentialsFile()): SavedOAuthSession | null {
  return savedOAuthSession(readCredentialsText(file), server)
}

/** Saves `token` as the credential for `server`, serialized through the shared credentials lock. */
export function saveCredential(token: string, server = softmaxServer(), file = credentialsFile()) {
  withCredentialsLockSync(file, () => writeCredentialUnlocked(file, server, token))
}

/** Saves an OAuth session (access token + refresh metadata) for `server` atomically at 0600 permissions. */
export function saveOAuthSession(
  session: SavedOAuthSession,
  server = softmaxServer(),
  file = credentialsFile(),
  options: { dropPlayerSessions?: boolean } = {}
) {
  withCredentialsLockSync(file, () => writeOAuthSessionUnlocked(file, server, session, options))
}

/** Removes the credential and OAuth session saved for `server`. `SOFTMAX_TOKEN`, when set, is not removed. */
export function forgetCredential(server = softmaxServer(), file = credentialsFile()) {
  withCredentialsLockSync(file, () => writeCredentialUnlocked(file, server, null))
}
