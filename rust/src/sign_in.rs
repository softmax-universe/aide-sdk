//! RFC 8628 Device Authorization Grant sign-in against `identity.softmax.com`
//! (matching `@softmax-universe/aide/node` and `@softmax-universe/identity-client`)
//! with automatic `refresh_token` rotation and cross-process lock safety.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

use reqwest::Url;
use serde::Deserialize;

use crate::credentials::{self, CredentialsLock, OAuthSession, now_unix_secs};
use crate::{Endpoints, Error};

pub const DEFAULT_IDENTITY_ISSUER: &str = "https://identity.softmax.com";
pub const DEFAULT_CLIENT_ID: &str = "softmax-cli";
pub const DEFAULT_RESOURCE: &str = "https://softmax.com/api";
pub const DEFAULT_SCOPES: &str =
    "openid profile email offline_access softmax:account cogents:converse";
pub const DEVICE_GRANT_TYPE: &str = "urn:ietf:params:oauth:grant-type:device_code";

const HTTP_TIMEOUT: Duration = Duration::from_secs(30);
const DEFAULT_POLL_INTERVAL_SECS: u64 = 5;
const SLOW_DOWN_INCREMENT: Duration = Duration::from_secs(5);
const LOCK_TIMEOUT: Duration = Duration::from_secs(15);
const LOCK_HEARTBEAT: Duration = Duration::from_secs(5);

/// Information returned by `/device/authorize` to display to the person.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeviceCodeInfo {
    pub user_code: String,
    pub verification_uri: String,
    pub verification_uri_complete: Option<String>,
    pub expires_in: u64,
    pub interval: u64,
}

impl DeviceCodeInfo {
    /// The URL to open in a browser (`verification_uri_complete` when provided,
    /// otherwise `verification_uri`).
    pub fn verification_url(&self) -> &str {
        self.verification_uri_complete
            .as_deref()
            .unwrap_or(&self.verification_uri)
    }
}

/// Configuration for RFC 8628 Device Code sign-in.
#[derive(Clone, Debug)]
pub struct SignInOptions {
    /// OAuth/OIDC issuer (`SOFTMAX_IDENTITY_ISSUER`, default `https://identity.softmax.com`).
    pub issuer: String,
    /// Public OAuth client ID (`SOFTMAX_IDENTITY_CLIENT_ID`, default `softmax-cli`).
    pub client_id: String,
    /// Target OAuth resource (`SOFTMAX_IDENTITY_RESOURCE`, default `https://softmax.com/api`).
    pub resource: Option<String>,
    /// Space-separated OAuth scopes (`SOFTMAX_IDENTITY_SCOPES`).
    pub scopes: String,
    /// Optional upper bound on waiting for browser approval (capped by `expires_in`).
    pub timeout: Option<Duration>,
    /// Skip attempting silent refresh of an expired saved session and start a new Device Code flow.
    pub force: bool,
    /// Optional override for the credentials file path.
    pub credentials_file: Option<PathBuf>,
}

impl Default for SignInOptions {
    fn default() -> Self {
        let issuer = std::env::var("SOFTMAX_IDENTITY_ISSUER")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_IDENTITY_ISSUER.to_owned());
        let client_id = std::env::var("SOFTMAX_IDENTITY_CLIENT_ID")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_CLIENT_ID.to_owned());
        let resource = std::env::var("SOFTMAX_IDENTITY_RESOURCE")
            .ok()
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty())
            .or_else(|| Some(DEFAULT_RESOURCE.to_owned()));
        let scopes = std::env::var("SOFTMAX_IDENTITY_SCOPES")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_SCOPES.to_owned());
        Self {
            issuer,
            client_id,
            resource,
            scopes,
            timeout: None,
            force: false,
            credentials_file: None,
        }
    }
}

#[derive(Deserialize)]
struct DeviceAuthorizeResponse {
    device_code: Option<String>,
    user_code: Option<String>,
    verification_uri: Option<String>,
    verification_uri_complete: Option<String>,
    expires_in: Option<u64>,
    interval: Option<u64>,
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: Option<String>,
    token_type: Option<String>,
    refresh_token: Option<String>,
    expires_in: Option<u64>,
    scope: Option<String>,
}

#[derive(Deserialize)]
struct OAuthErrorResponse {
    error: Option<String>,
}

fn oauth_http_client() -> Result<&'static reqwest::Client, Error> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    match CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(HTTP_TIMEOUT)
            .build()
            .map_err(|e| format!("Couldn't initialize HTTP client: {e}"))
    }) {
        Ok(client) => Ok(client),
        Err(msg) => Err(Error::Other(msg.clone())),
    }
}

fn is_loopback_host(host: Option<&str>) -> bool {
    matches!(host, Some("localhost" | "127.0.0.1" | "::1" | "[::1]"))
}

fn validate_safe_url(raw: &str, label: &str) -> Result<Url, Error> {
    if raw.is_empty() || raw.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(Error::Other(format!("Invalid {label}")));
    }
    let parsed = Url::parse(raw).map_err(|_| Error::Other(format!("Invalid {label}")))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(Error::Other(format!(
            "{label} must not contain credentials"
        )));
    }
    let local = parsed.scheme() == "http" && is_loopback_host(parsed.host_str());
    if parsed.scheme() != "https" && !local {
        return Err(Error::Other(format!(
            "{label} must use HTTPS outside localhost"
        )));
    }
    Ok(parsed)
}

fn normalize_issuer(raw: &str) -> Result<String, Error> {
    let parsed = validate_safe_url(raw, "Identity issuer")?;
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err(Error::Other(
            "Identity issuer must not contain a query or fragment".into(),
        ));
    }
    Ok(raw.trim_end_matches('/').to_owned())
}

fn validate_user_code(raw: &str) -> Result<String, Error> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return Err(Error::Other(
            "Identity returned an invalid user_code".into(),
        ));
    }
    Ok(trimmed.to_owned())
}

fn encode_form(pairs: &[(&str, &str)]) -> String {
    let mut url = Url::parse("http://localhost/").expect("valid base url");
    {
        let mut query = url.query_pairs_mut();
        for (k, v) in pairs {
            query.append_pair(k, v);
        }
    }
    url.query().unwrap_or("").to_owned()
}

fn known_oauth_error(code: &str) -> Option<&'static str> {
    match code {
        "authorization_pending" => Some("authorization_pending"),
        "slow_down" => Some("slow_down"),
        "access_denied" => Some("access_denied"),
        "expired_token" => Some("expired_token"),
        "invalid_grant" => Some("invalid_grant"),
        "invalid_client" => Some("invalid_client"),
        "invalid_scope" => Some("invalid_scope"),
        "unauthorized_client" => Some("unauthorized_client"),
        "invalid_request" => Some("invalid_request"),
        "unsupported_grant_type" => Some("unsupported_grant_type"),
        "server_error" => Some("server_error"),
        "temporarily_unavailable" => Some("temporarily_unavailable"),
        _ => None,
    }
}

async fn parse_oauth_error_code(response: reqwest::Response) -> Option<&'static str> {
    let body = response.text().await.ok()?;
    let parsed: OAuthErrorResponse = serde_json::from_str(&body).ok()?;
    parsed.error.as_deref().and_then(known_oauth_error)
}

fn format_oauth_error(code: Option<&str>, status: u16) -> Error {
    match code {
        Some("access_denied") => Error::Other("Sign-in was denied".into()),
        Some("expired_token") => Error::Other("The sign-in code expired; try again".into()),
        Some("invalid_grant") => Error::SignedOut,
        Some("invalid_client") => Error::Other("Softmax rejected the sign-in client".into()),
        Some("invalid_scope") => {
            Error::Other("Softmax rejected the requested sign-in scopes".into())
        }
        Some("unauthorized_client") => {
            Error::Other("This client is not authorized for device sign-in".into())
        }
        Some("invalid_request") => Error::Other("Softmax rejected the sign-in request".into()),
        Some("unsupported_grant_type") => {
            Error::Other("Identity does not support this sign-in grant type".into())
        }
        Some("server_error" | "temporarily_unavailable") => Error::Other(format!(
            "Identity is temporarily unavailable (HTTP {status})"
        )),
        // Never echo untrusted server error strings that could contain secrets.
        _ => Error::Other(format!("Softmax sign-in failed (HTTP {status})")),
    }
}

async fn parse_token_response(
    response: reqwest::Response,
    issuer: &str,
    client_id: &str,
    resource: Option<String>,
    fallback_scope: Option<String>,
    fallback_refresh_token: Option<String>,
) -> Result<OAuthSession, Error> {
    let body = response.text().await?;
    let parsed: TokenResponse = serde_json::from_str(&body)
        .map_err(|_| Error::Other("Identity returned an unreadable token response".into()))?;
    let access_token = parsed
        .access_token
        .filter(|token| !token.is_empty())
        .ok_or_else(|| Error::Other("Identity returned no access token".into()))?;
    if let Some(token_type) = parsed.token_type.as_deref()
        && !token_type.eq_ignore_ascii_case("bearer")
    {
        return Err(Error::Other(
            "Identity returned an unsupported token type".into(),
        ));
    }
    let refresh_token = parsed
        .refresh_token
        .filter(|token| !token.is_empty())
        .or(fallback_refresh_token);
    let expires_at = parsed
        .expires_in
        .filter(|secs| *secs > 0)
        .map(|secs| now_unix_secs().saturating_add(secs));
    let scope = parsed
        .scope
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .or(fallback_scope);
    Ok(OAuthSession {
        access_token,
        refresh_token,
        expires_at,
        issuer: issuer.to_owned(),
        client_id: client_id.to_owned(),
        resource,
        scope,
    })
}

struct AsyncLockGuard {
    _lock: CredentialsLock,
    heartbeat: tokio::task::JoinHandle<()>,
}

impl Drop for AsyncLockGuard {
    fn drop(&mut self) {
        self.heartbeat.abort();
    }
}

async fn acquire_lock_async(file: &Path) -> Result<AsyncLockGuard, Error> {
    let deadline = tokio::time::Instant::now() + LOCK_TIMEOUT;
    loop {
        if let Some(lock) = CredentialsLock::try_acquire(file)? {
            let lock_path = lock.path().to_path_buf();
            let owner = lock.owner().to_owned();
            let heartbeat = tokio::spawn(async move {
                loop {
                    tokio::time::sleep(LOCK_HEARTBEAT).await;
                    credentials::touch_lock_if_owned(&lock_path, &owner);
                }
            });
            return Ok(AsyncLockGuard {
                _lock: lock,
                heartbeat,
            });
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(Error::Other(
                "Timed out waiting for the Softmax credentials lock".into(),
            ));
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
}

/// Returns a valid credential for `endpoints`, automatically refreshing an
/// expired OAuth session using its `refresh_token` (with rotation and
/// cross-process locking). Returns `SOFTMAX_TOKEN` when set, or a legacy static
/// token as-is. Returns `Ok(None)` when signed out or when the refresh token
/// was rejected (`invalid_grant`, after clearing the stale session).
pub async fn refresh_credential(
    http: &reqwest::Client,
    endpoints: &Endpoints,
) -> Result<Option<String>, Error> {
    if let Ok(token) = std::env::var("SOFTMAX_TOKEN")
        && !token.is_empty()
    {
        return Ok(Some(token));
    }
    refresh_credential_in_file(http, &credentials::file(), &endpoints.server(), false).await
}

/// Same as [`refresh_credential`], targeting an explicit credentials file and
/// server key. When `force` is true, forces a refresh even if not yet expired.
pub async fn refresh_credential_in_file(
    _http: &reqwest::Client,
    file: &Path,
    server: &str,
    force: bool,
) -> Result<Option<String>, Error> {
    let Some(session) = credentials::read_session(file, server) else {
        return Ok(credentials::read(file, server));
    };
    if !force && !session.is_expired_now() {
        return Ok(Some(session.access_token));
    }
    if session.refresh_token.is_none() {
        return Ok(None);
    }

    let _lock = acquire_lock_async(file).await?;

    // Re-read inside the lock: another process or task may have already rotated the token.
    let Some(session) = credentials::read_session(file, server) else {
        return Ok(credentials::read(file, server));
    };
    if !force && !session.is_expired_now() {
        return Ok(Some(session.access_token));
    }
    let Some(refresh_token) = session.refresh_token.as_deref() else {
        return Ok(None);
    };

    let issuer = normalize_issuer(&session.issuer)?;
    let mut params = vec![
        ("grant_type", "refresh_token"),
        ("client_id", session.client_id.as_str()),
        ("refresh_token", refresh_token),
    ];
    if let Some(resource) = session.resource.as_deref().filter(|r| !r.is_empty()) {
        params.push(("resource", resource));
    }
    let body = encode_form(&params);

    let client = oauth_http_client()?;
    let response = client
        .post(format!("{issuer}/token"))
        .header(
            reqwest::header::CONTENT_TYPE,
            "application/x-www-form-urlencoded",
        )
        .header(reqwest::header::ACCEPT, "application/json")
        .body(body)
        .send()
        .await?;

    let status = response.status();
    if !status.is_success() {
        let error_code = parse_oauth_error_code(response).await;
        if error_code == Some("invalid_grant") {
            let latest = credentials::read_session(file, server);
            if latest.as_ref().and_then(|s| s.refresh_token.as_deref()) == Some(refresh_token) {
                let _ = credentials::write_unlocked(file, server, None);
            }
            return Ok(None);
        }
        return Err(format_oauth_error(error_code, status.as_u16()));
    }

    let rotated = parse_token_response(
        response,
        &issuer,
        &session.client_id,
        session.resource.clone(),
        session.scope.clone(),
        session.refresh_token.clone(),
    )
    .await?;

    // Re-verify the on-disk session was not signed out or replaced while `/token` was in flight.
    let latest = credentials::read_session(file, server);
    if latest.as_ref().and_then(|s| s.refresh_token.as_deref()) != Some(refresh_token) {
        return Ok(credentials::read(file, server));
    }

    credentials::write_session_unlocked(file, server, Some(&rotated), false)?;
    Ok(Some(rotated.access_token))
}

/// Signs in via RFC 8628 Device Code (using `SignInOptions::default()`), saves
/// the credential and OAuth session for every Softmax client on this machine,
/// and returns the access token. `on_url` receives the verification URL to
/// open, and the user code is printed to stderr per RFC 8628 §3.3.1. Prefer
/// [`sign_in_with_options`] to render `DeviceCodeInfo::user_code` in custom UI.
pub async fn sign_in(
    http: &reqwest::Client,
    endpoints: &Endpoints,
    on_url: impl FnOnce(&str),
) -> Result<String, Error> {
    let options = SignInOptions::default();
    sign_in_with_options(http, endpoints, &options, |info| {
        eprintln!(
            "Sign in at {} and enter code: {}",
            info.verification_uri, info.user_code
        );
        on_url(info.verification_url());
    })
    .await
}

/// Signs in via RFC 8628 Device Code with explicit options and full
/// [`DeviceCodeInfo`] notification, automatically refreshing an expired saved
/// session before prompting unless `options.force` is set.
pub async fn sign_in_with_options(
    http: &reqwest::Client,
    endpoints: &Endpoints,
    options: &SignInOptions,
    on_device_code: impl FnOnce(&DeviceCodeInfo),
) -> Result<String, Error> {
    let file = options
        .credentials_file
        .clone()
        .unwrap_or_else(credentials::file);
    let server = endpoints.server();
    let issuer = normalize_issuer(&options.issuer)?;
    let client_id = options.client_id.trim();
    if client_id.is_empty() {
        return Err(Error::Other("OAuth client_id must not be empty".into()));
    }

    if !options.force
        && let Some(existing) = credentials::read_session(&file, &server)
        && existing.is_expired_now()
        && existing.refresh_token.is_some()
        && existing.client_id == client_id
        && existing.issuer.trim_end_matches('/') == issuer
        && let Some(refreshed) = refresh_credential_in_file(http, &file, &server, false).await?
    {
        return Ok(refreshed);
    }

    let session = device_sign_in(http, options, on_device_code).await?;
    let _lock = acquire_lock_async(&file).await?;
    credentials::write_session_unlocked(&file, &server, Some(&session), true)?;
    Ok(session.access_token)
}

/// Signs in via RFC 8628 Device Code and returns the access token without
/// saving it. Prefer [`device_sign_in`] to render `DeviceCodeInfo::user_code`
/// in custom UI.
pub async fn browser_sign_in(
    http: &reqwest::Client,
    _endpoints: &Endpoints,
    on_url: impl FnOnce(&str),
) -> Result<String, Error> {
    let options = SignInOptions::default();
    let session = device_sign_in(http, &options, |info| {
        eprintln!(
            "Sign in at {} and enter code: {}",
            info.verification_uri, info.user_code
        );
        on_url(info.verification_url());
    })
    .await?;
    Ok(session.access_token)
}

/// Runs the RFC 8628 Device Authorization Grant against `options.issuer` and
/// returns the resulting [`OAuthSession`] without writing to disk.
pub async fn device_sign_in(
    _http: &reqwest::Client,
    options: &SignInOptions,
    on_device_code: impl FnOnce(&DeviceCodeInfo),
) -> Result<OAuthSession, Error> {
    let issuer = normalize_issuer(&options.issuer)?;
    let client_id = options.client_id.trim();
    if client_id.is_empty() {
        return Err(Error::Other("OAuth client_id must not be empty".into()));
    }
    let scopes = options.scopes.trim();
    if scopes.is_empty() {
        return Err(Error::Other("OAuth scopes must not be empty".into()));
    }
    let resource = options
        .resource
        .as_deref()
        .map(|r| r.trim().trim_end_matches('/').to_owned())
        .filter(|r| !r.is_empty());

    let mut params = vec![("client_id", client_id), ("scope", scopes)];
    if let Some(res) = resource.as_deref() {
        params.push(("resource", res));
    }

    let client = oauth_http_client()?;
    let start_response = client
        .post(format!("{issuer}/device/authorize"))
        .header(
            reqwest::header::CONTENT_TYPE,
            "application/x-www-form-urlencoded",
        )
        .header(reqwest::header::ACCEPT, "application/json")
        .body(encode_form(&params))
        .send()
        .await?;

    let start_status = start_response.status();
    if !start_status.is_success() {
        let code = parse_oauth_error_code(start_response).await;
        return Err(format_oauth_error(code, start_status.as_u16()));
    }

    let start_body = start_response.text().await?;
    let auth: DeviceAuthorizeResponse = serde_json::from_str(&start_body).map_err(|_| {
        Error::Other("Identity returned an unreadable device authorization response".into())
    })?;

    let device_code = auth
        .device_code
        .filter(|code| !code.is_empty())
        .ok_or_else(|| Error::Other("Identity returned no device_code".into()))?;
    let user_code = validate_user_code(
        auth.user_code
            .as_deref()
            .ok_or_else(|| Error::Other("Identity returned no user_code".into()))?,
    )?;
    let verification_uri = validate_safe_url(
        auth.verification_uri
            .as_deref()
            .ok_or_else(|| Error::Other("Identity returned no verification_uri".into()))?,
        "verification_uri",
    )?
    .into();
    let verification_uri_complete = match auth.verification_uri_complete.as_deref() {
        Some(uri) => Some(validate_safe_url(uri, "verification_uri_complete")?.into()),
        None => None,
    };
    let expires_in = auth
        .expires_in
        .filter(|secs| *secs > 0)
        .ok_or_else(|| Error::Other("Identity returned an invalid expires_in".into()))?;
    let interval = auth
        .interval
        .filter(|secs| *secs > 0)
        .unwrap_or(DEFAULT_POLL_INTERVAL_SECS);

    let info = DeviceCodeInfo {
        user_code,
        verification_uri,
        verification_uri_complete,
        expires_in,
        interval,
    };
    on_device_code(&info);

    let server_budget = Duration::from_secs(expires_in);
    let budget = options
        .timeout
        .map_or(server_budget, |limit| limit.min(server_budget));
    let deadline = tokio::time::Instant::now() + budget;
    let mut poll_interval = Duration::from_secs(interval);

    let poll_body = encode_form(&[
        ("grant_type", DEVICE_GRANT_TYPE),
        ("client_id", client_id),
        ("device_code", &device_code),
    ]);

    enum PollOutcome {
        Pending,
        SlowDown,
        Complete(OAuthSession),
    }

    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return Err(Error::Other("The sign-in timed out; try again".into()));
        }
        let remaining = deadline.saturating_duration_since(now);
        tokio::time::sleep(poll_interval.min(remaining)).await;
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return Err(Error::Other("The sign-in timed out; try again".into()));
        }
        let remaining = deadline.saturating_duration_since(now);

        // Enforce the deadline across request send, response body read, and JSON parsing.
        let outcome = tokio::time::timeout(remaining.min(HTTP_TIMEOUT), async {
            let response = client
                .post(format!("{issuer}/token"))
                .header(
                    reqwest::header::CONTENT_TYPE,
                    "application/x-www-form-urlencoded",
                )
                .header(reqwest::header::ACCEPT, "application/json")
                .body(poll_body.clone())
                .send()
                .await?;

            let status = response.status();
            if !status.is_success() {
                let error_code = parse_oauth_error_code(response).await;
                return match error_code {
                    Some("authorization_pending") => Ok(PollOutcome::Pending),
                    Some("slow_down") => Ok(PollOutcome::SlowDown),
                    other => Err(format_oauth_error(other, status.as_u16())),
                };
            }

            let session = parse_token_response(
                response,
                &issuer,
                client_id,
                resource.clone(),
                Some(scopes.to_owned()),
                None,
            )
            .await?;
            Ok(PollOutcome::Complete(session))
        })
        .await
        .map_err(|_| Error::Other("The sign-in timed out; try again".into()))??;

        match outcome {
            PollOutcome::Pending => continue,
            PollOutcome::SlowDown => {
                poll_interval += SLOW_DOWN_INCREMENT;
                continue;
            }
            PollOutcome::Complete(session) => {
                if tokio::time::Instant::now() >= deadline {
                    return Err(Error::Other("The sign-in timed out; try again".into()));
                }
                return Ok(session);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn issuer_validation_requires_https_outside_loopback_and_rejects_query_or_fragment() {
        assert_eq!(
            normalize_issuer("https://identity.softmax.com/").unwrap(),
            "https://identity.softmax.com"
        );
        assert_eq!(
            normalize_issuer("http://127.0.0.1:8080/").unwrap(),
            "http://127.0.0.1:8080"
        );
        assert_eq!(
            normalize_issuer("http://localhost:8080").unwrap(),
            "http://localhost:8080"
        );
        assert!(normalize_issuer("http://identity.softmax.com").is_err());
        assert!(normalize_issuer("https://user:pass@identity.softmax.com").is_err());
        assert!(normalize_issuer("https://identity.softmax.com?tenant=demo").is_err());
        assert!(normalize_issuer("https://identity.softmax.com#frag").is_err());
        assert!(validate_safe_url("javascript:alert(1)", "verification_uri").is_err());
    }

    #[test]
    fn unknown_oauth_errors_never_echo_untrusted_text() {
        assert_eq!(known_oauth_error("secret-refresh-token"), None);
        let err = format_oauth_error(None, 400).to_string();
        assert_eq!(err, "Softmax sign-in failed (HTTP 400)");
    }

    #[test]
    fn form_encoding_escapes_special_characters() {
        let encoded = encode_form(&[
            ("grant_type", DEVICE_GRANT_TYPE),
            ("client_id", DEFAULT_CLIENT_ID),
            ("scope", "openid softmax:account cogents:converse"),
        ]);
        assert!(
            encoded.contains("grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code")
        );
        assert!(encoded.contains("client_id=softmax-cli"));
        assert!(encoded.contains("scope=openid+softmax%3Aaccount+cogents%3Aconverse"));
    }
}
