//! The credential every Softmax client on this machine shares: `SOFTMAX_TOKEN`,
//! or the one saved for a server in the file the `softmax login` command
//! writes. A sign-in in any client, or with that command, is a sign-in for
//! all of them.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use crate::{Endpoints, Error};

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

/// Removes the credential saved for these endpoints' server. `SOFTMAX_TOKEN`,
/// when set, is not this function's to remove.
pub fn forget(endpoints: &Endpoints) -> Result<(), Error> {
    write(&file(), &endpoints.server(), None)
}

/// The credential saved for `server` in the credentials file at `file`.
pub fn read(file: &Path, server: &str) -> Option<String> {
    saved(&fs::read_to_string(file).ok()?, server)
}

/// Saves `token` for `server` in the credentials file at `file`, or removes
/// the server's credential when `token` is `None`.
pub fn write(file: &Path, server: &str, token: Option<&str>) -> Result<(), Error> {
    let failed = |e: std::io::Error| Error::Other(format!("Couldn't save the credential: {e}"));
    let before = match fs::read_to_string(file) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(failed(e)),
    };
    let after = with_credential(&before, server, token)?;
    if after == before {
        return Ok(());
    }
    let dir = file.parent().unwrap_or(Path::new("."));
    let mut make = fs::DirBuilder::new();
    make.recursive(true);
    // Whole or not at all, and never readable by another account on the way.
    let mut create = fs::OpenOptions::new();
    create.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
        make.mode(0o700);
        create.mode(0o600);
    }
    make.create(dir).map_err(failed)?;
    let nonce = std::time::UNIX_EPOCH
        .elapsed()
        .unwrap_or_default()
        .as_nanos();
    let temporary = dir.join(format!(".credentials-{}-{nonce}", std::process::id()));
    let written = create
        .open(&temporary)
        .and_then(|mut out| {
            out.write_all(after.as_bytes())
                .and_then(|()| out.sync_all())
        })
        .and_then(|()| fs::rename(&temporary, file));
    if written.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    written.map_err(failed)
}

fn unquoted(text: &str) -> &str {
    let text = text.trim();
    let quoted = text.len() >= 2
        && (text.starts_with('\'') || text.starts_with('"'))
        && text.chars().next() == text.chars().last();
    if quoted {
        &text[1..text.len() - 1]
    } else {
        text
    }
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

/// The key of a `key: value` or `key:` line.
fn key_of(line: &str) -> &str {
    let line = line.trim();
    match line.find(": ") {
        Some(separator) if separator > 0 => unquoted(&line[..separator]),
        _ => line.strip_suffix(':').map(unquoted).unwrap_or(""),
    }
}

/// The account credential for `server` in the text of the credentials file.
fn saved(credentials: &str, server: &str) -> Option<String> {
    let mut in_tokens = false;
    for line in credentials.lines() {
        if is_blank(line) {
            continue;
        }
        if indent_of(line) == 0 {
            in_tokens = line.trim() == "tokens:";
            continue;
        }
        if let Some(separator) = line.find(": ").filter(|at| in_tokens && *at > 0)
            && unquoted(&line[..separator]) == server
        {
            let token = unquoted(&line[separator + 2..]);
            return (!token.is_empty()).then(|| token.to_owned());
        }
    }
    None
}

/// Replaces what the top-level mapping `name` holds for `server` with
/// `value`, or removes it when `value` is `None`. The file is the block YAML
/// the `softmax` command writes; anything else under `name` is refused, not
/// guessed at.
fn set_entry(
    lines: &mut Vec<String>,
    name: &str,
    server: &str,
    value: Option<&str>,
) -> Result<(), Error> {
    let Some(start) = lines
        .iter()
        .position(|line| is_top(line) && key_of(line) == name)
    else {
        if let Some(value) = value {
            lines.push(format!("{name}:"));
            lines.push(format!("  '{server}': '{value}'"));
        }
        return Ok(());
    };
    let header = lines[start].trim();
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
    if let Some(value) = value {
        let entry = format!("{}'{server}': '{value}'", " ".repeat(indent));
        lines.insert(start + 1, entry);
        end += 1;
    }
    // A mapping left without entries has to say so: a bare `name:` would read
    // as null.
    let empty = lines[start + 1..end].iter().all(|line| is_blank(line));
    lines[start] = format!("{name}:{}", if empty { " {}" } else { "" });
    Ok(())
}

/// The text of the credentials file with `token` saved for `server`, or with
/// the server's credential removed when `token` is `None`. As the `softmax`
/// command does, it drops the server's player sessions when the credential
/// changes, since they belonged to the old one.
fn with_credential(credentials: &str, server: &str, token: Option<&str>) -> Result<String, Error> {
    let unusable = |text: &str| text.chars().any(|c| c == '\'' || c.is_control());
    if unusable(server) || unusable(token.unwrap_or("")) {
        return Err(Error::Other(
            "A Softmax server or credential cannot hold quotes or control characters.".into(),
        ));
    }
    if saved(credentials, server).as_deref() == token {
        return Ok(credentials.to_owned());
    }
    let mut lines: Vec<String> = credentials.lines().map(str::to_owned).collect();
    while lines.last().is_some_and(|line| line.trim().is_empty()) {
        lines.pop();
    }
    set_entry(&mut lines, "player_sessions", server, None)?;
    set_entry(&mut lines, "tokens", server, token)?;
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
        assert!(with_credential("", SERVER, Some("it's")).is_err());
        assert!(with_credential("", SERVER, Some("two\nlines")).is_err());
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
