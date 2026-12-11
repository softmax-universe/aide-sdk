//! The credential every Softmax client on this machine shares: `SOFTMAX_TOKEN`,
//! or the one saved for a server in the file the `softmax login` command
//! writes. A sign-in in any client, or with that command, is a sign-in for
//! all of them.

use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::{Endpoints, Error};

const LOCK_STALE_SECS: u64 = 60;
const LOCK_TIMEOUT_SECS: u64 = 15;
const DEFAULT_REFRESH_SKEW_SECS: u64 = 30;

static NONCE_COUNTER: AtomicU64 = AtomicU64::new(1);

/// OAuth session metadata persisted alongside `tokens` in `credentials.yaml`
/// so expired access tokens can be refreshed automatically via `refresh_token`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OAuthSession {
    pub access_token: String,
    pub refresh_token: Option<String>,
    /// Unix epoch timestamp in seconds when `access_token` expires.
    pub expires_at: Option<u64>,
    pub issuer: String,
    pub client_id: String,
    pub resource: Option<String>,
    pub scope: Option<String>,
}

impl OAuthSession {
    /// Whether this session is expired or within `skew_secs` of expiring at `now_secs`.
    pub fn is_expired(&self, now_secs: u64, skew_secs: u64) -> bool {
        self.expires_at
            .is_some_and(|exp| exp <= now_secs.saturating_add(skew_secs))
    }

    /// Whether this session is expired or within 30 seconds of expiring right now.
    pub fn is_expired_now(&self) -> bool {
        self.is_expired(now_unix_secs(), DEFAULT_REFRESH_SKEW_SECS)
    }
}

pub(crate) fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

/// An exclusive cross-process lock held via `<dir>/.credentials.lock`.
pub(crate) struct CredentialsLock {
    path: PathBuf,
    owner: String,
}

impl CredentialsLock {
    /// Tries once to create the lock file exclusively. Returns `Ok(None)` if
    /// another holder currently owns a non-stale lock.
    pub(crate) fn try_acquire(credentials_file: &Path) -> Result<Option<Self>, Error> {
        let failed =
            |e: std::io::Error| Error::Other(format!("Couldn't lock credentials file: {e}"));
        let dir = credentials_file.parent().unwrap_or(Path::new("."));
        ensure_private_dir(dir)?;
        let lock_path = dir.join(".credentials.lock");
        let owner = unique_owner_token();

        let mut create = fs::OpenOptions::new();
        create.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            create.mode(0o600);
        }

        match create.open(&lock_path) {
            Ok(mut out) => {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = out.set_permissions(fs::Permissions::from_mode(0o600));
                }
                if let Err(e) = out.write_all(owner.as_bytes()) {
                    let _ = fs::remove_file(&lock_path);
                    return Err(failed(e));
                }
                Ok(Some(Self {
                    path: lock_path,
                    owner,
                }))
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                try_reclaim_stale_lock(&lock_path);
                Ok(None)
            }
            Err(e) => Err(failed(e)),
        }
    }

    /// Acquires the lock synchronously with bounded retries.
    pub(crate) fn acquire_blocking(credentials_file: &Path) -> Result<Self, Error> {
        let deadline = Instant::now() + Duration::from_secs(LOCK_TIMEOUT_SECS);
        loop {
            if let Some(guard) = Self::try_acquire(credentials_file)? {
                return Ok(guard);
            }
            if Instant::now() >= deadline {
                return Err(Error::Other(
                    "Timed out waiting for the Softmax credentials lock".into(),
                ));
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// Renews the lock file's modification timestamp while owned by this holder.
    #[cfg_attr(not(feature = "native-auth"), allow(dead_code))]
    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    #[cfg_attr(not(feature = "native-auth"), allow(dead_code))]
    pub(crate) fn owner(&self) -> &str {
        &self.owner
    }
}

#[cfg_attr(not(feature = "native-auth"), allow(dead_code))]
pub(crate) fn touch_lock_if_owned(path: &Path, owner: &str) {
    if fs::read_to_string(path).ok().as_deref() == Some(owner)
        && let Ok(file) = fs::OpenOptions::new().write(true).open(path)
    {
        let _ = file.set_modified(SystemTime::now());
    }
}

impl Drop for CredentialsLock {
    fn drop(&mut self) {
        if fs::read_to_string(&self.path).ok().as_deref() == Some(self.owner.as_str()) {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn unique_owner_token() -> String {
    let nanos = UNIX_EPOCH.elapsed().unwrap_or_default().as_nanos();
    let seq = NONCE_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{}-{nanos}-{seq}", std::process::id())
}

fn is_pid_definitely_dead(content: &str) -> bool {
    let Some(pid_str) = content.trim().split('-').next() else {
        return false;
    };
    let Ok(pid) = pid_str.parse::<u32>() else {
        return false;
    };
    if pid == 0 {
        return false;
    }
    #[cfg(target_os = "linux")]
    {
        !Path::new(&format!("/proc/{pid}")).exists()
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = pid;
        false
    }
}

fn try_reclaim_stale_lock(lock_path: &Path) {
    let Ok(meta) = fs::symlink_metadata(lock_path) else {
        return;
    };
    if meta.file_type().is_symlink() {
        let _ = fs::remove_file(lock_path);
        return;
    }
    let Ok(observed) = fs::read_to_string(lock_path) else {
        return;
    };
    let expired = meta
        .modified()
        .ok()
        .and_then(|m| SystemTime::now().duration_since(m).ok())
        .is_some_and(|age| age > Duration::from_secs(LOCK_STALE_SECS));
    if !expired && !is_pid_definitely_dead(&observed) {
        return;
    }

    // Serialize stale reclamation so two reclaimers cannot unlink a newly acquired lock.
    let reclaim_path = lock_path.with_extension("lock.reclaim");
    let reclaim_owner = unique_owner_token();
    let mut create = fs::OpenOptions::new();
    create.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        create.mode(0o600);
    }
    match create.open(&reclaim_path) {
        Ok(mut out) => {
            let _ = out.write_all(reclaim_owner.as_bytes());
            drop(out);
            if fs::read_to_string(lock_path).ok().as_deref() == Some(observed.as_str()) {
                let _ = fs::remove_file(lock_path);
            }
            if fs::read_to_string(&reclaim_path).ok().as_deref() == Some(reclaim_owner.as_str()) {
                let _ = fs::remove_file(&reclaim_path);
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            if let Ok(reclaim_meta) = fs::symlink_metadata(&reclaim_path)
                && reclaim_meta
                    .modified()
                    .ok()
                    .and_then(|m| SystemTime::now().duration_since(m).ok())
                    .is_some_and(|age| age > Duration::from_secs(LOCK_STALE_SECS))
            {
                let _ = fs::remove_file(&reclaim_path);
            }
        }
        Err(_) => {}
    }
}

fn ensure_private_dir(dir: &Path) -> Result<(), Error> {
    let failed =
        |e: std::io::Error| Error::Other(format!("Couldn't prepare credentials directory: {e}"));
    let mut make = fs::DirBuilder::new();
    make.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        make.mode(0o700);
    }
    make.create(dir).map_err(failed)?;
    let meta = fs::symlink_metadata(dir).map_err(failed)?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(Error::Other(
            "The Softmax credentials directory must be a real directory, not a symlink.".into(),
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o077 != 0 {
            fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).map_err(failed)?;
        }
    }
    Ok(())
}

fn write_atomic(file: &Path, content: &str) -> Result<(), Error> {
    let failed = |e: std::io::Error| Error::Other(format!("Couldn't save the credential: {e}"));
    let dir = file.parent().unwrap_or(Path::new("."));
    ensure_private_dir(dir)?;
    match fs::symlink_metadata(file) {
        Ok(meta) if meta.file_type().is_symlink() || !meta.is_file() => {
            return Err(Error::Other(
                "The Softmax credentials path must be a regular file, not a symlink.".into(),
            ));
        }
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(failed(e)),
    }
    // Whole or not at all, and never readable by another account on the way.
    let mut create = fs::OpenOptions::new();
    create.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        create.mode(0o600);
    }
    let temporary = dir.join(format!(".credentials-{}", unique_owner_token()));
    let written = create
        .open(&temporary)
        .and_then(|mut out| {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                out.set_permissions(fs::Permissions::from_mode(0o600))?;
            }
            out.write_all(content.as_bytes())
                .and_then(|()| out.sync_all())
        })
        .and_then(|()| fs::rename(&temporary, file));
    if written.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    written.map_err(failed)
}

fn read_text(file: &Path) -> Result<String, Error> {
    match fs::symlink_metadata(file) {
        Ok(meta) if meta.file_type().is_symlink() || !meta.is_file() => {
            return Err(Error::Other(
                "The Softmax credentials path must be a regular file, not a symlink.".into(),
            ));
        }
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(String::new()),
        Err(e) => return Err(Error::Other(format!("Couldn't read the credential: {e}"))),
    }
    match fs::read_to_string(file) {
        Ok(text) => Ok(text),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(Error::Other(format!("Couldn't read the credential: {e}"))),
    }
}

/// The file `softmax login` saves credentials in: `credentials.yaml` in
/// `SOFTMAX_CONFIG_DIR`, or in `~/.softmax`.
pub fn file() -> PathBuf {
    std::env::var_os("SOFTMAX_CONFIG_DIR")
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::home_dir().unwrap_or_default().join(".softmax"))
        .join("credentials.yaml")
}

/// The credential to act as the person: `SOFTMAX_TOKEN` when set, else the one
/// saved for these endpoints' server. `None` when there is neither.
pub fn load(endpoints: &Endpoints) -> Option<String> {
    std::env::var("SOFTMAX_TOKEN")
        .ok()
        .filter(|token| !token.is_empty())
        .or_else(|| read(&file(), &endpoints.server()))
}

/// Saves `token` as the credential for these endpoints' server.
pub fn save(endpoints: &Endpoints, token: &str) -> Result<(), Error> {
    write(&file(), &endpoints.server(), Some(token))
}

/// Removes the credential and any saved OAuth session for these endpoints'
/// server. `SOFTMAX_TOKEN`, when set, is not this function's to remove.
pub fn forget(endpoints: &Endpoints) -> Result<(), Error> {
    write(&file(), &endpoints.server(), None)
}

/// The credential saved for `server` in the credentials file at `file`.
pub fn read(file: &Path, server: &str) -> Option<String> {
    let text = read_text(file).ok()?;
    saved(&text, server)
}

/// The OAuth session saved for these endpoints' server, or `None` when absent
/// or superseded by a different entry under `tokens`.
pub fn load_session(endpoints: &Endpoints) -> Option<OAuthSession> {
    read_session(&file(), &endpoints.server())
}

/// The OAuth session saved for `server` in `file`, or `None` when absent or
/// superseded by a different entry under `tokens`.
pub fn read_session(file: &Path, server: &str) -> Option<OAuthSession> {
    let text = read_text(file).ok()?;
    saved_session(&text, server)
}

/// Saves `session` (both under `tokens` and `oauth_sessions`) for these
/// endpoints' server, dropping cached player sessions for that server.
pub fn save_session(endpoints: &Endpoints, session: &OAuthSession) -> Result<(), Error> {
    write_session(&file(), &endpoints.server(), Some(session), true)
}

/// Saves `token` for `server` in the credentials file at `file`, or removes
/// the server's credential when `token` is `None`. Serialized through the
/// shared `.credentials.lock`.
pub fn write(file: &Path, server: &str, token: Option<&str>) -> Result<(), Error> {
    let _lock = CredentialsLock::acquire_blocking(file)?;
    write_unlocked(file, server, token)
}

/// Saves `session` for `server` in `file`, or removes the server's credential
/// and OAuth session when `session` is `None`. Serialized through the shared
/// `.credentials.lock`.
pub fn write_session(
    file: &Path,
    server: &str,
    session: Option<&OAuthSession>,
    drop_player_sessions: bool,
) -> Result<(), Error> {
    let _lock = CredentialsLock::acquire_blocking(file)?;
    write_session_unlocked(file, server, session, drop_player_sessions)
}

pub(crate) fn write_unlocked(file: &Path, server: &str, token: Option<&str>) -> Result<(), Error> {
    let before = read_text(file)?;
    let after = with_credential(&before, server, token)?;
    if after == before {
        return Ok(());
    }
    write_atomic(file, &after)
}

pub(crate) fn write_session_unlocked(
    file: &Path,
    server: &str,
    session: Option<&OAuthSession>,
    drop_player_sessions: bool,
) -> Result<(), Error> {
    let before = read_text(file)?;
    let after = with_oauth_session(&before, server, session, drop_player_sessions)?;
    if after == before {
        return Ok(());
    }
    write_atomic(file, &after)
}

/// Strips an unquoted YAML `# ...` comment from `text`.
fn strip_yaml_comment(text: &str) -> &str {
    let bytes = text.as_bytes();
    let mut quote: Option<u8> = None;
    let mut i = 0;
    while i < bytes.len() {
        let ch = bytes[i];
        match quote {
            Some(b'\'') => {
                if ch == b'\'' {
                    if i + 1 < bytes.len() && bytes[i + 1] == b'\'' {
                        i += 1;
                    } else {
                        quote = None;
                    }
                }
            }
            Some(b'"') => {
                if ch == b'\\' {
                    i += 1;
                } else if ch == b'"' {
                    quote = None;
                }
            }
            _ => {
                if ch == b'\'' || ch == b'"' {
                    quote = Some(ch);
                } else if ch == b'#' && (i == 0 || bytes[i - 1].is_ascii_whitespace()) {
                    return text[..i].trim_end();
                }
            }
        }
        i += 1;
    }
    text.trim_end()
}

fn unquoted(text: &str) -> String {
    let text = strip_yaml_comment(text).trim();
    if text.len() >= 2 && text.starts_with('\'') && text.ends_with('\'') {
        return text[1..text.len() - 1].replace("''", "'");
    }
    if text.len() >= 2 && text.starts_with('"') && text.ends_with('"') {
        return text[1..text.len() - 1].to_owned();
    }
    text.to_owned()
}

fn yaml_single_quoted(text: &str) -> String {
    format!("'{}'", text.replace('\'', "''"))
}

fn indent_of(line: &str) -> usize {
    line.len() - line.trim_start().len()
}

fn is_blank(line: &str) -> bool {
    line.trim().is_empty() || line.trim().starts_with('#')
}

fn is_top(line: &str) -> bool {
    !is_blank(line) && indent_of(line) == 0
}

/// Splits a YAML `key: value` or `key:` line respecting quotes and inline comments.
fn split_mapping_line(line: &str) -> Option<(String, String, bool)> {
    let cleaned = strip_yaml_comment(line).trim();
    if cleaned.is_empty() {
        return None;
    }
    let bytes = cleaned.as_bytes();
    let mut quote: Option<u8> = None;
    let mut i = 0;
    while i < bytes.len() {
        let ch = bytes[i];
        match quote {
            Some(b'\'') => {
                if ch == b'\'' {
                    if i + 1 < bytes.len() && bytes[i + 1] == b'\'' {
                        i += 1;
                    } else {
                        quote = None;
                    }
                }
            }
            Some(b'"') => {
                if ch == b'\\' {
                    i += 1;
                } else if ch == b'"' {
                    quote = None;
                }
            }
            _ => {
                if ch == b'\'' || ch == b'"' {
                    quote = Some(ch);
                } else if ch == b':' && (i + 1 == bytes.len() || bytes[i + 1] == b' ') {
                    let key = unquoted(&cleaned[..i]);
                    if key.is_empty() {
                        return None;
                    }
                    let rest = cleaned[i + 1..].trim();
                    return Some((key, unquoted(rest), !rest.is_empty()));
                }
            }
        }
        i += 1;
    }
    None
}

/// The key of a `key: value` or `key:` line.
fn key_of(line: &str) -> String {
    split_mapping_line(line).map_or_else(String::new, |(k, _, _)| k)
}

fn assert_safe_yaml(text: &str) -> Result<(), Error> {
    if text.chars().any(char::is_control) {
        return Err(Error::Other(
            "A Softmax server or credential cannot hold control characters.".into(),
        ));
    }
    Ok(())
}

/// The account credential for `server` in the text of the credentials file.
fn saved(credentials: &str, server: &str) -> Option<String> {
    let mut in_tokens = false;
    for line in credentials.lines() {
        if is_blank(line) {
            continue;
        }
        if indent_of(line) == 0 {
            in_tokens = key_of(line) == "tokens";
            continue;
        }
        if !in_tokens {
            continue;
        }
        if let Some((key, value, has_value)) = split_mapping_line(line)
            && has_value
            && key == server
        {
            return (!value.is_empty()).then_some(value);
        }
    }
    None
}

/// The OAuth session saved for `server` in `credentials`, or `None` if absent
/// or if `tokens[server]` was changed or removed externally.
pub fn saved_session(credentials: &str, server: &str) -> Option<OAuthSession> {
    let active_token = saved(credentials, server)?;
    let lines: Vec<&str> = credentials.lines().collect();
    let start = lines
        .iter()
        .position(|line| is_top(line) && key_of(line) == "oauth_sessions")?;
    let end = (start + 1..lines.len())
        .find(|at| is_top(lines[*at]))
        .unwrap_or(lines.len());
    let entry_indent = lines[start + 1..end]
        .iter()
        .find(|line| !is_blank(line))
        .map(|line| indent_of(line))?;

    let mut block_start = None;
    for (offset, line) in lines[start + 1..end].iter().enumerate() {
        if is_blank(line) || indent_of(line) != entry_indent {
            continue;
        }
        if let Some((key, _, has_value)) = split_mapping_line(line)
            && key == server
            && !has_value
        {
            block_start = Some(start + 1 + offset + 1);
            break;
        }
    }
    let block_start = block_start?;

    let mut fields: HashMap<String, String> = HashMap::new();
    for line in &lines[block_start..end] {
        if is_blank(line) {
            continue;
        }
        if indent_of(line) <= entry_indent {
            break;
        }
        if let Some((key, value, has_value)) = split_mapping_line(line)
            && has_value
            && !value.is_empty()
        {
            fields.insert(key, value);
        }
    }

    let access_token = fields.remove("access_token")?;
    let issuer = fields.remove("issuer")?;
    let client_id = fields.remove("client_id")?;
    if access_token != active_token {
        return None;
    }

    let expires_at = fields.get("expires_at").map(|raw| {
        // Malformed expiry metadata fails safe to expired (0) instead of never expiring.
        raw.parse::<u64>().unwrap_or(0)
    });

    Some(OAuthSession {
        access_token,
        refresh_token: fields.remove("refresh_token"),
        expires_at,
        issuer,
        client_id,
        resource: fields.remove("resource"),
        scope: fields.remove("scope"),
    })
}

/// Replaces what the top-level mapping `name` holds for `server` with
/// `entry_lines`, or removes it when `entry_lines` is `None`.
fn set_mapping_entry(
    lines: &mut Vec<String>,
    name: &str,
    server: &str,
    entry_lines: Option<&[String]>,
) -> Result<(), Error> {
    let Some(start) = lines
        .iter()
        .position(|line| is_top(line) && key_of(line) == name)
    else {
        if let Some(entry_lines) = entry_lines {
            lines.push(format!("{name}:"));
            for entry in entry_lines {
                lines.push(format!("  {entry}"));
            }
        }
        return Ok(());
    };
    let header = strip_yaml_comment(&lines[start]).trim();
    let rest = header[header.find(':').map_or(header.len(), |at| at + 1)..].trim();
    if !rest.is_empty() && rest != "{}" {
        return Err(Error::Other(format!(
            "The Softmax credentials file has a \"{name}\" this client cannot edit."
        )));
    }
    let mut end = (start + 1..lines.len())
        .find(|at| is_top(&lines[*at]))
        .unwrap_or(lines.len());
    let indent = lines[start + 1..end]
        .iter()
        .find(|line| !is_blank(line))
        .map_or(2, |line| indent_of(line));
    let mut at = start + 1;
    while at < end {
        let line = &lines[at];
        if is_blank(line) || indent_of(line) != indent || key_of(line) != server {
            at += 1;
            continue;
        }
        // The entry, and whatever is nested under it.
        let mut after = at + 1;
        while after < end && (is_blank(&lines[after]) || indent_of(&lines[after]) > indent) {
            after += 1;
        }
        lines.drain(at..after);
        end -= after - at;
    }
    if let Some(entry_lines) = entry_lines {
        let pad = " ".repeat(indent);
        for (idx, entry) in entry_lines.iter().enumerate() {
            lines.insert(start + 1 + idx, format!("{pad}{entry}"));
        }
        end += entry_lines.len();
    }
    // A mapping left without entries has to say so: a bare `name:` would read
    // as null.
    let empty = lines[start + 1..end].iter().all(|line| is_blank(line));
    lines[start] = format!("{name}:{}", if empty { " {}" } else { "" });
    Ok(())
}

fn set_entry(
    lines: &mut Vec<String>,
    name: &str,
    server: &str,
    value: Option<&str>,
) -> Result<(), Error> {
    let entry = value.map(|v| {
        vec![format!(
            "{}: {}",
            yaml_single_quoted(server),
            yaml_single_quoted(v)
        )]
    });
    set_mapping_entry(lines, name, server, entry.as_deref())
}

fn oauth_session_lines(server: &str, session: &OAuthSession) -> Vec<String> {
    let mut out = vec![
        format!("{}:", yaml_single_quoted(server)),
        format!(
            "  access_token: {}",
            yaml_single_quoted(&session.access_token)
        ),
    ];
    if let Some(refresh) = &session.refresh_token {
        out.push(format!("  refresh_token: {}", yaml_single_quoted(refresh)));
    }
    if let Some(expires_at) = session.expires_at {
        out.push(format!("  expires_at: {expires_at}"));
    }
    out.push(format!("  issuer: {}", yaml_single_quoted(&session.issuer)));
    out.push(format!(
        "  client_id: {}",
        yaml_single_quoted(&session.client_id)
    ));
    if let Some(resource) = &session.resource {
        out.push(format!("  resource: {}", yaml_single_quoted(resource)));
    }
    if let Some(scope) = &session.scope {
        out.push(format!("  scope: {}", yaml_single_quoted(scope)));
    }
    out
}

fn validate_session(server: &str, session: &OAuthSession) -> Result<(), Error> {
    assert_safe_yaml(server)?;
    assert_safe_yaml(&session.access_token)?;
    assert_safe_yaml(&session.issuer)?;
    assert_safe_yaml(&session.client_id)?;
    if let Some(refresh) = &session.refresh_token {
        assert_safe_yaml(refresh)?;
    }
    if let Some(resource) = &session.resource {
        assert_safe_yaml(resource)?;
    }
    if let Some(scope) = &session.scope {
        assert_safe_yaml(scope)?;
    }
    if session.access_token.is_empty() || session.issuer.is_empty() || session.client_id.is_empty()
    {
        return Err(Error::Other(
            "A Softmax OAuth session requires access_token, issuer, and client_id.".into(),
        ));
    }
    Ok(())
}

/// The text of the credentials file with `token` saved for `server`, or with
/// the server's credential removed when `token` is `None`. As the `softmax`
/// command does, it drops the server's player sessions and any stale OAuth
/// session when the credential changes, since they belonged to the old one.
fn with_credential(credentials: &str, server: &str, token: Option<&str>) -> Result<String, Error> {
    assert_safe_yaml(server)?;
    assert_safe_yaml(token.unwrap_or(""))?;
    if saved(credentials, server).as_deref() == token
        && saved_session(credentials, server).is_none()
    {
        return Ok(credentials.to_owned());
    }
    let mut lines: Vec<String> = credentials.lines().map(str::to_owned).collect();
    while lines.last().is_some_and(|line| line.trim().is_empty()) {
        lines.pop();
    }
    set_entry(&mut lines, "player_sessions", server, None)?;
    set_entry(&mut lines, "tokens", server, token)?;
    set_mapping_entry(&mut lines, "oauth_sessions", server, None)?;
    Ok(lines.join("\n") + "\n")
}

/// The text of the credentials file with `session` saved for `server` under
/// both `tokens` and `oauth_sessions`, or removed when `session` is `None`.
pub fn with_oauth_session(
    credentials: &str,
    server: &str,
    session: Option<&OAuthSession>,
    drop_player_sessions: bool,
) -> Result<String, Error> {
    let Some(session) = session else {
        return with_credential(credentials, server, None);
    };
    validate_session(server, session)?;
    let mut lines: Vec<String> = credentials.lines().map(str::to_owned).collect();
    while lines.last().is_some_and(|line| line.trim().is_empty()) {
        lines.pop();
    }
    if drop_player_sessions {
        set_entry(&mut lines, "player_sessions", server, None)?;
    }
    set_entry(&mut lines, "tokens", server, Some(&session.access_token))?;
    let block = oauth_session_lines(server, session);
    set_mapping_entry(&mut lines, "oauth_sessions", server, Some(&block))?;
    Ok(lines.join("\n") + "\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    const SERVER: &str = "https://softmax.com/api";
    const LOCAL: &str = "http://localhost:3102/api";
    // The file as the `softmax` command writes it.
    const SAVED: &str = "player_sessions:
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
  'https://softmax.com/api': \"the-credential\"
";

    #[test]
    fn the_saved_credential_is_the_servers_own() {
        assert_eq!(saved(SAVED, SERVER).as_deref(), Some("the-credential"));
        assert_eq!(saved(SAVED, LOCAL).as_deref(), Some("local-credential"));
        assert_eq!(saved(SAVED, "https://other.example/api"), None);
        assert_eq!(saved("", SERVER), None);
        assert_eq!(saved("player_sessions: {}\ntokens: {}\n", SERVER), None);
    }

    #[test]
    fn a_first_credential_makes_the_mapping_it_needs() {
        let first = "tokens:\n  'https://softmax.com/api': 'new'\n";
        assert_eq!(with_credential("", SERVER, Some("new")).unwrap(), first);
        assert_eq!(
            with_credential("player_sessions: {}\ntokens: {}\n", SERVER, Some("new")).unwrap(),
            format!("player_sessions: {{}}\n{first}")
        );
    }

    #[test]
    fn another_credential_drops_only_the_sessions_of_the_old_one() {
        // The same credential again changes nothing.
        assert_eq!(
            with_credential(SAVED, SERVER, Some("the-credential")).unwrap(),
            SAVED
        );
        assert_eq!(
            with_credential(SAVED, SERVER, Some("new")).unwrap(),
            "player_sessions:
  http://localhost:3102/api:
    active: null
    cache: {}
tokens:
  'https://softmax.com/api': 'new'
  http://localhost:3102/api: local-credential
"
        );
    }

    #[test]
    fn forgetting_the_last_credential_leaves_mappings_the_command_can_read() {
        let one = with_credential("", SERVER, Some("new")).unwrap();
        let two = with_credential(&one, LOCAL, Some("local")).unwrap();
        let one = with_credential(&two, SERVER, None).unwrap();
        assert_eq!(with_credential(&one, LOCAL, None).unwrap(), "tokens: {}\n");
        let only = "player_sessions:\n  https://softmax.com/api:\n    active: null\ntokens:\n  https://softmax.com/api: old\n";
        assert_eq!(
            with_credential(only, SERVER, None).unwrap(),
            "player_sessions: {}\ntokens: {}\n"
        );
    }

    #[test]
    fn what_cannot_be_edited_safely_is_refused() {
        assert!(with_credential("tokens: {a: b}\n", SERVER, Some("new")).is_err());
        assert!(with_credential("", SERVER, Some("two\nlines")).is_err());
    }

    #[test]
    fn oauth_session_round_trips_apostrophes_comments_and_external_token_changes() {
        let session = OAuthSession {
            access_token: "access-1".into(),
            refresh_token: Some("refresh's-opaque-token".into()),
            expires_at: Some(1_800_000_000),
            issuer: "https://identity.softmax.com".into(),
            client_id: "softmax-cli".into(),
            resource: Some(SERVER.into()),
            scope: Some("openid offline_access".into()),
        };
        let yaml = with_oauth_session(SAVED, SERVER, Some(&session), true).unwrap();
        assert_eq!(saved(&yaml, SERVER).as_deref(), Some("access-1"));
        assert_eq!(saved(&yaml, LOCAL).as_deref(), Some("local-credential"));
        assert_eq!(saved_session(&yaml, SERVER).as_ref(), Some(&session));
        assert_eq!(saved_session(&yaml, LOCAL), None);

        // Inline YAML comments are stripped cleanly.
        let commented = "tokens:\n  'https://softmax.com/api': 'access-1' # active\noauth_sessions:\n  'https://softmax.com/api': # entry\n    access_token: 'access-1'\n    refresh_token: 'rot''1' # rotation\n    expires_at: 1000 # expired\n    issuer: 'https://identity.softmax.com'\n    client_id: 'softmax-cli'\n";
        let parsed = saved_session(commented, SERVER).unwrap();
        assert_eq!(parsed.refresh_token.as_deref(), Some("rot'1"));
        assert_eq!(parsed.expires_at, Some(1000));

        // Malformed expires_at fails safe to expired (0).
        let bad_exp = commented.replace("expires_at: 1000 # expired", "expires_at: not-a-number");
        assert_eq!(saved_session(&bad_exp, SERVER).unwrap().expires_at, Some(0));

        // If another tool overwrites `tokens[server]`, the stale OAuth session is ignored.
        let replaced = yaml.replacen("'access-1'", "'legacy-override'", 1);
        assert_eq!(saved(&replaced, SERVER).as_deref(), Some("legacy-override"));
        assert_eq!(saved_session(&replaced, SERVER), None);

        // Forgetting drops both tokens and oauth_sessions for that server.
        let cleared = with_credential(&yaml, SERVER, None).unwrap();
        assert_eq!(saved(&cleared, SERVER), None);
        assert_eq!(saved_session(&cleared, SERVER), None);
        assert!(cleared.contains("oauth_sessions: {}"));
    }

    #[test]
    fn a_saved_credential_is_read_back_and_private() {
        let dir = std::env::temp_dir().join(format!("softmax-aide-{}", std::process::id()));
        let file = dir.join("softmax").join("credentials.yaml");
        assert_eq!(read(&file, SERVER), None);
        write(&file, SERVER, Some("the-credential")).unwrap();
        assert_eq!(read(&file, SERVER).as_deref(), Some("the-credential"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode(&file), 0o600);
            assert_eq!(mode(file.parent().unwrap()), 0o700);
        }
        write(&file, SERVER, None).unwrap();
        assert_eq!(read(&file, SERVER), None);
        // Only the credentials file is left behind.
        assert_eq!(fs::read_dir(file.parent().unwrap()).unwrap().count(), 1);
        fs::remove_dir_all(dir).unwrap();
    }
}
