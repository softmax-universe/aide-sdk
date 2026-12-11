//! Sign-in and workspace lifecycle against a scripted platform API: which
//! requests are made, in what order, with what credential and body, and what
//! each answer becomes. The fixture is a local HTTP server, not Softmax.
#![cfg(feature = "native-auth")]

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use softmax_aide::workspace::{self, Workspace};
use softmax_aide::{Endpoints, Error, sign_in};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const TOKEN: &str = "test-credential";

/// One request the platform received.
#[derive(Clone, Debug, PartialEq)]
struct Seen {
    /// The method and path, as in `GET /v2/hermes`.
    call: String,
    authorization: Option<String>,
    /// The JSON body, or null without one.
    body: Value,
}

/// A platform API that answers each scripted route the same way every time,
/// and anything else with 501.
struct Platform {
    port: u16,
    seen: Arc<Mutex<Vec<Seen>>>,
    server: tokio::task::JoinHandle<()>,
}

impl Platform {
    async fn start(routes: &[(&str, u16, Value)]) -> Self {
        let routes: HashMap<String, (u16, Value)> = routes
            .iter()
            .map(|(call, status, body)| ((*call).to_owned(), (*status, body.clone())))
            .collect();
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let record = seen.clone();
        let server = tokio::spawn(async move {
            loop {
                let (mut stream, _) = listener.accept().await.unwrap();
                let request = read_request(&mut stream).await;
                let (status, body) = routes.get(&request.call).cloned().unwrap_or((
                    501,
                    json!({ "detail": format!("The script has no answer to {}", request.call) }),
                ));
                record.lock().unwrap().push(request);
                let body = body.to_string();
                let response = format!(
                    "HTTP/1.1 {status} Scripted\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes()).await;
            }
        });
        Self { port, seen, server }
    }

    fn endpoints(&self) -> Endpoints {
        Endpoints {
            site: format!("http://127.0.0.1:{}", self.port),
            api: format!("http://127.0.0.1:{}/api/observatory", self.port),
        }
    }

    fn seen(&self) -> Vec<Seen> {
        self.seen.lock().unwrap().clone()
    }

    /// The requests received, in order, as `METHOD /path`.
    fn calls(&self) -> Vec<String> {
        self.seen().into_iter().map(|seen| seen.call).collect()
    }
}

impl Drop for Platform {
    fn drop(&mut self) {
        self.server.abort();
    }
}

async fn read_request(stream: &mut TcpStream) -> Seen {
    let mut bytes = Vec::new();
    let mut buf = [0u8; 4096];
    let (head, body_at) = loop {
        let n = stream.read(&mut buf).await.unwrap();
        assert!(n > 0, "the client closed before finishing its request");
        bytes.extend_from_slice(&buf[..n]);
        if let Some(end) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
            break (String::from_utf8(bytes[..end].to_vec()).unwrap(), end + 4);
        }
    };
    let mut lines = head.lines();
    let mut words = lines.next().unwrap().split_whitespace();
    let (method, target) = (words.next().unwrap(), words.next().unwrap());
    let headers: HashMap<String, String> = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| (name.to_ascii_lowercase(), value.trim().to_owned()))
        .collect();
    let length: usize = headers
        .get("content-length")
        .map_or(0, |length| length.parse().unwrap());
    while bytes.len() < body_at + length {
        let n = stream.read(&mut buf).await.unwrap();
        assert!(n > 0, "the client closed before finishing its body");
        bytes.extend_from_slice(&buf[..n]);
    }
    Seen {
        call: format!(
            "{method} {}",
            target.strip_prefix("/api/observatory").unwrap_or(target)
        ),
        authorization: headers.get("authorization").cloned(),
        body: serde_json::from_slice(&bytes[body_at..]).unwrap_or(Value::Null),
    }
}

/// A workspace record as the platform sends it, with the fields this client
/// doesn't read.
fn record(player: &str, status: &str) -> Value {
    json!({
        "provisioning_id": "58bda2da-38b3-4d5e-9f3a-0c1d2e3f4a5b",
        "player_id": player,
        "status": status,
        "backend": "hosted",
        "connected": status == "ready",
        "can_stop": true,
        "can_reset": true,
        "detail": "",
    })
}

fn workspace_of(player: &str, status: &str) -> Workspace {
    Workspace {
        id: "58bda2da-38b3-4d5e-9f3a-0c1d2e3f4a5b".into(),
        player_id: player.into(),
        status: status.into(),
    }
}

fn player(id: &str, is_default: bool, disabled: bool) -> Value {
    json!({
        "id": id,
        "name": id,
        "is_default": is_default,
        "disabled_at": disabled.then_some("2026-01-01T00:00:00Z"),
    })
}

#[tokio::test]
async fn whoami_names_the_account_the_credential_belongs_to() {
    let platform = Platform::start(&[(
        "GET /whoami",
        200,
        json!({ "subject_type": "user", "user_email": "player@example.com", "scopes": [] }),
    )])
    .await;
    let http = reqwest::Client::new();
    let email = workspace::whoami(&http, &platform.endpoints(), TOKEN)
        .await
        .unwrap();
    assert_eq!(email, "player@example.com");
    assert_eq!(
        platform.seen(),
        [Seen {
            call: "GET /whoami".into(),
            authorization: Some(format!("Bearer {TOKEN}")),
            body: Value::Null,
        }]
    );
}

#[tokio::test]
async fn a_credential_softmax_does_not_know_is_signed_out() {
    let http = reqwest::Client::new();
    for (status, body) in [
        (401, json!({ "detail": "Not authenticated" })),
        (403, json!({ "detail": "Forbidden" })),
        (
            200,
            json!({ "subject_type": "anonymous", "user_email": "unknown" }),
        ),
    ] {
        let platform = Platform::start(&[("GET /whoami", status, body)]).await;
        let refused = workspace::whoami(&http, &platform.endpoints(), TOKEN).await;
        assert!(matches!(refused, Err(Error::SignedOut)), "{status}");
    }
}

#[tokio::test]
async fn looking_up_the_workspace_starts_nothing() {
    let http = reqwest::Client::new();
    let none = Platform::start(&[("GET /v2/hermes", 200, Value::Null)]).await;
    assert_eq!(
        workspace::current(&http, &none.endpoints(), TOKEN)
            .await
            .unwrap(),
        None
    );
    assert_eq!(none.calls(), ["GET /v2/hermes"]);

    // A stopped workspace is reported as it is, not woken.
    let stopped = Platform::start(&[("GET /v2/hermes", 200, record("ply_1", "stopped"))]).await;
    assert_eq!(
        workspace::current(&http, &stopped.endpoints(), TOKEN)
            .await
            .unwrap(),
        Some(workspace_of("ply_1", "stopped"))
    );
    assert_eq!(stopped.calls(), ["GET /v2/hermes"]);
    assert_eq!(
        stopped.seen()[0].authorization,
        Some(format!("Bearer {TOKEN}"))
    );
}

#[tokio::test]
async fn a_refused_lookup_is_reported_with_its_status() {
    let http = reqwest::Client::new();
    let platform = Platform::start(&[(
        "GET /v2/hermes",
        409,
        json!({ "detail": "This player is disabled" }),
    )])
    .await;
    for refused in [
        workspace::current(&http, &platform.endpoints(), TOKEN)
            .await
            .map(|_| ()),
        workspace::ensure_running(&http, &platform.endpoints(), TOKEN)
            .await
            .map(|_| ()),
    ] {
        match refused {
            Err(Error::Http {
                status: 409,
                detail,
            }) => {
                assert!(detail.contains("This player is disabled"))
            }
            other => panic!("expected the platform's refusal, got {other:?}"),
        }
    }
    // Nothing was started after the refusal.
    assert_eq!(platform.calls(), ["GET /v2/hermes", "GET /v2/hermes"]);

    let expired = Platform::start(&[("GET /v2/hermes", 401, json!({}))]).await;
    assert!(matches!(
        workspace::ensure_running(&http, &expired.endpoints(), TOKEN).await,
        Err(Error::SignedOut)
    ));
}

#[tokio::test]
async fn a_workspace_that_is_not_stopped_is_used_as_it_is() {
    let http = reqwest::Client::new();
    for status in ["ready", "provisioning", "resetting", "failed"] {
        let platform = Platform::start(&[("GET /v2/hermes", 200, record("ply_1", status))]).await;
        assert_eq!(
            workspace::ensure_running(&http, &platform.endpoints(), TOKEN)
                .await
                .unwrap(),
            workspace_of("ply_1", status)
        );
        assert_eq!(platform.calls(), ["GET /v2/hermes"], "{status}");
    }
}

#[tokio::test]
async fn a_stopped_workspace_is_resumed_through_its_lifecycle() {
    let http = reqwest::Client::new();
    for status in ["stopped", "stopping", "suspended"] {
        let platform = Platform::start(&[
            ("GET /v2/hermes", 200, record("ply_1", status)),
            (
                "PUT /v2/cogents/ply_1/hermes/lifecycle",
                200,
                record("ply_1", "provisioning"),
            ),
        ])
        .await;
        assert_eq!(
            workspace::ensure_running(&http, &platform.endpoints(), TOKEN)
                .await
                .unwrap(),
            workspace_of("ply_1", "provisioning"),
            "{status}"
        );
        assert_eq!(
            platform.seen()[1],
            Seen {
                call: "PUT /v2/cogents/ply_1/hermes/lifecycle".into(),
                authorization: Some(format!("Bearer {TOKEN}")),
                body: json!({ "desired_state": "running" }),
            }
        );
        assert_eq!(platform.calls().len(), 2);
    }
}

#[tokio::test]
async fn an_account_without_a_workspace_gets_one_for_its_default_active_player() {
    let http = reqwest::Client::new();
    for (players, chosen) in [
        // A disabled default is passed over for the active default.
        (
            json!([
                player("ply_old", true, true),
                player("ply_a", false, false),
                player("ply_b", true, false)
            ]),
            "ply_b",
        ),
        // With no default among the active players, the first of them.
        (
            json!([
                player("ply_old", true, true),
                player("ply_a", false, false),
                player("ply_b", false, false)
            ]),
            "ply_a",
        ),
    ] {
        let start = format!("PUT /v2/cogents/{chosen}/hermes");
        let platform = Platform::start(&[
            ("GET /v2/hermes", 200, Value::Null),
            ("GET /players", 200, players),
            ("POST /v2/cogents", 201, json!({ "id": chosen })),
            (&start, 200, record(chosen, "provisioning")),
        ])
        .await;
        assert_eq!(
            workspace::ensure_running(&http, &platform.endpoints(), TOKEN)
                .await
                .unwrap(),
            workspace_of(chosen, "provisioning")
        );
        let seen = platform.seen();
        assert_eq!(
            platform.calls(),
            ["GET /v2/hermes", "GET /players", "POST /v2/cogents", &start]
        );
        assert_eq!(seen[2].body, json!({ "player_id": chosen }));
        assert_eq!(seen[3].body, json!({}));
        for request in seen {
            assert_eq!(request.authorization, Some(format!("Bearer {TOKEN}")));
        }
    }
}

#[tokio::test]
async fn an_account_with_no_active_player_gets_no_workspace() {
    let http = reqwest::Client::new();
    for players in [json!([]), json!([player("ply_old", true, true)])] {
        let platform = Platform::start(&[
            ("GET /v2/hermes", 200, Value::Null),
            ("GET /players", 200, players),
        ])
        .await;
        match workspace::ensure_running(&http, &platform.endpoints(), TOKEN).await {
            Err(Error::Other(why)) => assert_eq!(why, "Your account has no active player."),
            other => panic!("expected a refusal, got {other:?}"),
        }
        assert_eq!(platform.calls(), ["GET /v2/hermes", "GET /players"]);
    }
}

#[tokio::test]
async fn a_refused_provisioning_step_ends_the_sequence() {
    let http = reqwest::Client::new();
    let players = json!([player("ply_1", true, false)]);

    // The player can't be made a cogent: no workspace is asked for.
    let no_cogent = Platform::start(&[
        ("GET /v2/hermes", 200, Value::Null),
        ("GET /players", 200, players.clone()),
        (
            "POST /v2/cogents",
            404,
            json!({ "detail": "Player ply_1 not found" }),
        ),
    ])
    .await;
    assert!(matches!(
        workspace::ensure_running(&http, &no_cogent.endpoints(), TOKEN).await,
        Err(Error::Http { status: 404, .. })
    ));
    assert_eq!(no_cogent.calls().last().unwrap(), "POST /v2/cogents");

    // The workspace is refused: the refusal is what the caller gets.
    let no_workspace = Platform::start(&[
        ("GET /v2/hermes", 200, Value::Null),
        ("GET /players", 200, players),
        ("POST /v2/cogents", 201, json!({ "id": "ply_1" })),
        (
            "PUT /v2/cogents/ply_1/hermes",
            409,
            json!({ "detail": "Only one hosted player per user is supported" }),
        ),
    ])
    .await;
    match workspace::ensure_running(&http, &no_workspace.endpoints(), TOKEN).await {
        Err(Error::Http {
            status: 409,
            detail,
        }) => {
            assert!(detail.contains("Only one hosted player"))
        }
        other => panic!("expected the platform's refusal, got {other:?}"),
    }

    // A resume the platform refuses is reported the same way.
    let no_resume = Platform::start(&[
        ("GET /v2/hermes", 200, record("ply_1", "suspended")),
        (
            "PUT /v2/cogents/ply_1/hermes/lifecycle",
            409,
            json!({ "detail": "This workspace is being reset" }),
        ),
    ])
    .await;
    assert!(matches!(
        workspace::ensure_running(&http, &no_resume.endpoints(), TOKEN).await,
        Err(Error::Http { status: 409, .. })
    ));
}

#[tokio::test]
async fn an_id_that_would_change_the_request_path_is_never_sent() {
    let http = reqwest::Client::new();
    let resume = Platform::start(&[(
        "GET /v2/hermes",
        200,
        record("ply_1/../../admin", "stopped"),
    )])
    .await;
    assert!(matches!(
        workspace::ensure_running(&http, &resume.endpoints(), TOKEN).await,
        Err(Error::Other(_))
    ));
    assert_eq!(resume.calls(), ["GET /v2/hermes"]);

    let provision = Platform::start(&[
        ("GET /v2/hermes", 200, Value::Null),
        (
            "GET /players",
            200,
            json!([player("ply_1?as=admin", true, false)]),
        ),
    ])
    .await;
    assert!(matches!(
        workspace::ensure_running(&http, &provision.endpoints(), TOKEN).await,
        Err(Error::Other(_))
    ));
    assert_eq!(provision.calls(), ["GET /v2/hermes", "GET /players"]);
}

type SeenFormRequest = (String, HashMap<String, String>);

/// A scripted RFC 8628 Identity server for Device Code + refresh_token tests.
struct IdentityServer {
    port: u16,
    seen: Arc<Mutex<Vec<SeenFormRequest>>>,
    server: tokio::task::JoinHandle<()>,
}

struct IdentityState {
    authorize_interval: u64,
    authorize_expires_in: u64,
    omit_complete_uri: bool,
    device_responses: std::collections::VecDeque<(u16, Value)>,
    refresh_responses: std::collections::VecDeque<(u16, Value)>,
    refresh_delay: std::time::Duration,
}

impl IdentityServer {
    async fn start(state: IdentityState) -> Self {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let state = Arc::new(Mutex::new(state));
        let seen_clone = seen.clone();
        let server = tokio::spawn(async move {
            loop {
                let (mut stream, _) = listener.accept().await.unwrap();
                let seen_req = seen_clone.clone();
                let state_req = state.clone();
                tokio::spawn(async move {
                    let (call, form) = read_form_request(&mut stream).await;
                    seen_req.lock().unwrap().push((call.clone(), form.clone()));
                    let (status, body, delay) = match call.as_str() {
                        "POST /device/authorize" => {
                            let st = state_req.lock().unwrap();
                            let uri = format!("http://127.0.0.1:{port}/device");
                            let mut payload = json!({
                                "device_code": "dev_secret_code_123",
                                "user_code": "RUST-1234",
                                "verification_uri": uri,
                                "expires_in": st.authorize_expires_in,
                                "interval": st.authorize_interval,
                            });
                            if !st.omit_complete_uri {
                                payload["verification_uri_complete"] = json!(format!(
                                    "http://127.0.0.1:{port}/device?user_code=RUST-1234"
                                ));
                            }
                            (200, payload, std::time::Duration::ZERO)
                        }
                        "POST /token" => {
                            let grant = form.get("grant_type").map(String::as_str).unwrap_or("");
                            let mut st = state_req.lock().unwrap();
                            if grant == sign_in::DEVICE_GRANT_TYPE {
                                let (code, val) = st
                                    .device_responses
                                    .pop_front()
                                    .unwrap_or((400, json!({ "error": "authorization_pending" })));
                                (code, val, std::time::Duration::ZERO)
                            } else if grant == "refresh_token" {
                                let delay = st.refresh_delay;
                                let (code, val) = st
                                    .refresh_responses
                                    .pop_front()
                                    .unwrap_or((400, json!({ "error": "invalid_grant" })));
                                (code, val, delay)
                            } else {
                                (
                                    400,
                                    json!({ "error": "unsupported_grant_type" }),
                                    std::time::Duration::ZERO,
                                )
                            }
                        }
                        _ => (
                            404,
                            json!({ "error": "not_found" }),
                            std::time::Duration::ZERO,
                        ),
                    };
                    if !delay.is_zero() {
                        tokio::time::sleep(delay).await;
                    }
                    let body = body.to_string();
                    let response = format!(
                        "HTTP/1.1 {status} Scripted\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(response.as_bytes()).await;
                });
            }
        });
        Self { port, seen, server }
    }

    fn issuer(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    fn seen(&self) -> Vec<SeenFormRequest> {
        self.seen.lock().unwrap().clone()
    }
}

impl Drop for IdentityServer {
    fn drop(&mut self) {
        self.server.abort();
    }
}

async fn read_form_request(stream: &mut TcpStream) -> (String, HashMap<String, String>) {
    let mut bytes = Vec::new();
    let mut buf = [0u8; 4096];
    let (head, body_at) = loop {
        let n = stream.read(&mut buf).await.unwrap();
        assert!(n > 0, "the client closed before finishing its request");
        bytes.extend_from_slice(&buf[..n]);
        if let Some(end) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
            break (String::from_utf8(bytes[..end].to_vec()).unwrap(), end + 4);
        }
    };
    let mut lines = head.lines();
    let mut words = lines.next().unwrap().split_whitespace();
    let (method, target) = (words.next().unwrap(), words.next().unwrap());
    let headers: HashMap<String, String> = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| (name.to_ascii_lowercase(), value.trim().to_owned()))
        .collect();
    let length: usize = headers
        .get("content-length")
        .map_or(0, |length| length.parse().unwrap());
    while bytes.len() < body_at + length {
        let n = stream.read(&mut buf).await.unwrap();
        assert!(n > 0, "the client closed before finishing its body");
        bytes.extend_from_slice(&buf[..n]);
    }
    let body = String::from_utf8_lossy(&bytes[body_at..body_at + length]);
    let form = reqwest::Url::parse(&format!("http://localhost/?{body}"))
        .unwrap()
        .query_pairs()
        .into_owned()
        .collect();
    (format!("{method} {target}"), form)
}

#[tokio::test]
async fn device_code_handles_pending_and_saves_session_at_0600() {
    use std::collections::VecDeque;
    let idp = IdentityServer::start(IdentityState {
        authorize_interval: 1,
        authorize_expires_in: 60,
        omit_complete_uri: false,
        device_responses: VecDeque::from([
            (400, json!({ "error": "authorization_pending" })),
            (
                200,
                json!({
                    "access_token": "rust-access-1",
                    "refresh_token": "rust-refresh-1",
                    "token_type": "Bearer",
                    "expires_in": 3600,
                    "scope": sign_in::DEFAULT_SCOPES,
                }),
            ),
        ]),
        refresh_responses: VecDeque::new(),
        refresh_delay: std::time::Duration::ZERO,
    })
    .await;

    let dir = std::env::temp_dir().join(format!("softmax-rust-dc-{}", std::process::id()));
    let file = dir.join("credentials.yaml");
    let endpoints = Endpoints::for_server("https://softmax.com/api");
    let options = sign_in::SignInOptions {
        issuer: idp.issuer(),
        credentials_file: Some(file.clone()),
        ..sign_in::SignInOptions::default()
    };
    let mut captured = None;
    let token =
        sign_in::sign_in_with_options(&reqwest::Client::new(), &endpoints, &options, |info| {
            captured = Some(info.clone());
        })
        .await
        .unwrap();
    assert_eq!(token, "rust-access-1");

    let info = captured.expect("on_device_code was invoked");
    assert_eq!(info.user_code, "RUST-1234");
    assert_eq!(
        info.verification_url(),
        format!("{}/device?user_code=RUST-1234", idp.issuer())
    );

    // Check authorize & token requests.
    let seen = idp.seen();
    assert_eq!(seen[0].0, "POST /device/authorize");
    assert_eq!(
        seen[0].1.get("client_id").map(String::as_str),
        Some("softmax-cli")
    );
    assert_eq!(
        seen[0].1.get("resource").map(String::as_str),
        Some("https://softmax.com/api")
    );
    assert_eq!(
        seen[0].1.get("scope").map(String::as_str),
        Some(sign_in::DEFAULT_SCOPES)
    );
    assert_eq!(seen[1].0, "POST /token");
    assert_eq!(seen[2].0, "POST /token");

    // Verify persistence and permissions.
    assert_eq!(
        softmax_aide::credentials::read(&file, "https://softmax.com/api").as_deref(),
        Some("rust-access-1")
    );
    let session = softmax_aide::credentials::read_session(&file, "https://softmax.com/api")
        .expect("OAuth session saved");
    assert_eq!(session.refresh_token.as_deref(), Some("rust-refresh-1"));
    assert_eq!(session.issuer, idp.issuer());
    assert_eq!(session.client_id, "softmax-cli");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&file).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn device_code_slow_down_adds_five_seconds_and_handles_terminal_errors() {
    use std::collections::VecDeque;
    let idp = IdentityServer::start(IdentityState {
        authorize_interval: 1,
        authorize_expires_in: 60,
        omit_complete_uri: true,
        device_responses: VecDeque::from([
            (400, json!({ "error": "slow_down" })),
            (
                200,
                json!({
                    "access_token": "after-slow-down",
                    "refresh_token": "refresh-after-slow-down",
                    "token_type": "Bearer",
                    "expires_in": 3600,
                }),
            ),
        ]),
        refresh_responses: VecDeque::new(),
        refresh_delay: std::time::Duration::ZERO,
    })
    .await;

    let start = tokio::time::Instant::now();
    let options = sign_in::SignInOptions {
        issuer: idp.issuer(),
        ..sign_in::SignInOptions::default()
    };
    let session = sign_in::device_sign_in(&reqwest::Client::new(), &options, |info| {
        assert_eq!(info.verification_uri_complete, None);
        assert_eq!(info.verification_url(), format!("{}/device", idp.issuer()));
    })
    .await
    .unwrap();
    assert_eq!(session.access_token, "after-slow-down");
    // First poll at 1s -> slow_down -> second poll at 1s + 6s = 7s total.
    assert!(
        start.elapsed() >= std::time::Duration::from_secs(6),
        "expected >= 6s elapsed (1s + 6s after slow_down), got {:?}",
        start.elapsed()
    );

    // access_denied and expired_token fail cleanly without leaking device_code.
    for (oauth_error, expected_msg) in [("access_denied", "denied"), ("expired_token", "expired")] {
        let err_idp = IdentityServer::start(IdentityState {
            authorize_interval: 1,
            authorize_expires_in: 30,
            omit_complete_uri: false,
            device_responses: VecDeque::from([(400, json!({ "error": oauth_error }))]),
            refresh_responses: VecDeque::new(),
            refresh_delay: std::time::Duration::ZERO,
        })
        .await;
        let opts = sign_in::SignInOptions {
            issuer: err_idp.issuer(),
            ..sign_in::SignInOptions::default()
        };
        let err = sign_in::device_sign_in(&reqwest::Client::new(), &opts, |_| {})
            .await
            .unwrap_err()
            .to_string();
        assert!(
            err.to_lowercase().contains(expected_msg),
            "expected {expected_msg} in {err}"
        );
        assert!(
            !err.contains("dev_secret_code_123"),
            "device_code leaked in error: {err}"
        );
    }
}

#[tokio::test]
async fn expired_session_auto_refreshes_rotates_and_serializes_concurrent_callers() {
    use std::collections::VecDeque;
    let idp = IdentityServer::start(IdentityState {
        authorize_interval: 1,
        authorize_expires_in: 60,
        omit_complete_uri: false,
        device_responses: VecDeque::new(),
        refresh_responses: VecDeque::from([
            (
                200,
                json!({
                    "access_token": "rotated-access-2",
                    "refresh_token": "rotated-refresh-2",
                    "token_type": "Bearer",
                    "expires_in": 3600,
                }),
            ),
            (
                200,
                json!({
                    "access_token": "rotated-access-3",
                    "refresh_token": "rotated-refresh-3",
                    "token_type": "Bearer",
                    "expires_in": 3600,
                }),
            ),
        ]),
        refresh_delay: std::time::Duration::from_millis(60),
    })
    .await;

    let dir = std::env::temp_dir().join(format!("softmax-rust-ref-{}", std::process::id()));
    let file = dir.join("credentials.yaml");
    let server = "https://softmax.com/api";
    let expired = softmax_aide::credentials::OAuthSession {
        access_token: "old-access-1".into(),
        refresh_token: Some("old-refresh-1".into()),
        expires_at: Some(1_000),
        issuer: idp.issuer(),
        client_id: "softmax-cli".into(),
        resource: Some(server.into()),
        scope: Some(sign_in::DEFAULT_SCOPES.into()),
    };
    softmax_aide::credentials::write_session(&file, server, Some(&expired), true).unwrap();

    // Two concurrent refresh callers serialize via `.credentials.lock`: only ONE HTTP refresh runs.
    let http = reqwest::Client::new();
    let (a, b) = tokio::join!(
        sign_in::refresh_credential_in_file(&http, &file, server, false),
        sign_in::refresh_credential_in_file(&http, &file, server, false),
    );
    assert_eq!(a.unwrap().as_deref(), Some("rotated-access-2"));
    assert_eq!(b.unwrap().as_deref(), Some("rotated-access-2"));
    assert_eq!(
        idp.seen().len(),
        1,
        "concurrent refresh should only hit /token once"
    );
    let saved = softmax_aide::credentials::read_session(&file, server).unwrap();
    assert_eq!(saved.refresh_token.as_deref(), Some("rotated-refresh-2"));

    // Expired session in sign_in_with_options refreshes silently without prompting!
    let expired_again = softmax_aide::credentials::OAuthSession {
        expires_at: Some(1_000),
        ..saved
    };
    softmax_aide::credentials::write_session(&file, server, Some(&expired_again), false).unwrap();
    let mut prompted = false;
    let endpoints = Endpoints::for_server(server);
    let options = sign_in::SignInOptions {
        issuer: idp.issuer(),
        credentials_file: Some(file.clone()),
        ..sign_in::SignInOptions::default()
    };
    let silent = sign_in::sign_in_with_options(&http, &endpoints, &options, |_| {
        prompted = true;
    })
    .await
    .unwrap();
    assert!(!prompted, "expired refreshable session should not prompt");
    assert_eq!(silent, "rotated-access-3");

    // Legacy static token without OAuth metadata is returned as-is without contacting IdP.
    softmax_aide::credentials::write(&file, server, Some("legacy-static-token")).unwrap();
    assert_eq!(
        sign_in::refresh_credential_in_file(&http, &file, server, false)
            .await
            .unwrap()
            .as_deref(),
        Some("legacy-static-token")
    );

    // invalid_grant clears the stale credential cleanly.
    let revoked = softmax_aide::credentials::OAuthSession {
        access_token: "stale-access".into(),
        refresh_token: Some("revoked-refresh".into()),
        expires_at: Some(1_000),
        issuer: idp.issuer(),
        client_id: "softmax-cli".into(),
        resource: Some(server.into()),
        scope: None,
    };
    softmax_aide::credentials::write_session(&file, server, Some(&revoked), false).unwrap();
    assert_eq!(
        sign_in::refresh_credential_in_file(&http, &file, server, false)
            .await
            .unwrap(),
        None
    );
    assert_eq!(softmax_aide::credentials::read(&file, server), None);

    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn a_credential_is_filed_under_the_server_the_softmax_command_names() {
    let endpoints = Endpoints::for_server("https://softmax.example/api/");
    assert_eq!(endpoints.site, "https://softmax.example");
    assert_eq!(endpoints.api, "https://softmax.example/api/observatory");
    assert_eq!(endpoints.server(), "https://softmax.example/api");
}

/// `softmax-sign-in`, as a Nim or Qt program runs it: verification URL on line 1,
/// `Code: <user_code>` on line 2, credential + OAuth session saved at 0600, and exit 0.
#[tokio::test]
async fn the_sign_in_program_saves_the_credential_every_client_reads() {
    use std::collections::VecDeque;
    use std::io::{BufRead, BufReader};
    use std::process::{Command, Stdio};

    let idp = IdentityServer::start(IdentityState {
        authorize_interval: 1,
        authorize_expires_in: 60,
        omit_complete_uri: false,
        device_responses: VecDeque::from([(
            200,
            json!({
                "access_token": "the-credential",
                "refresh_token": "the-refresh-token",
                "token_type": "Bearer",
                "expires_in": 3600,
            }),
        )]),
        refresh_responses: VecDeque::from([(
            200,
            json!({
                "access_token": "refreshed-cli-credential",
                "refresh_token": "refreshed-cli-refresh",
                "token_type": "Bearer",
                "expires_in": 3600,
            }),
        )]),
        refresh_delay: std::time::Duration::ZERO,
    })
    .await;

    let server = format!("{}/api", idp.issuer());
    let issuer = idp.issuer();
    let dir = std::env::temp_dir().join(format!("softmax-sign-in-{}", std::process::id()));
    let bin = env!("CARGO_BIN_EXE_softmax-sign-in");
    let run_cli = {
        let server = server.clone();
        let issuer = issuer.clone();
        let dir = dir.clone();
        move |arg: &'static str| {
            let server = server.clone();
            let issuer = issuer.clone();
            let dir = dir.clone();
            tokio::task::spawn_blocking(move || {
                let mut command = Command::new(bin);
                command
                    .arg(arg)
                    .env("SOFTMAX_API_URL", &server)
                    .env("SOFTMAX_IDENTITY_ISSUER", &issuer)
                    .env("SOFTMAX_CONFIG_DIR", &dir)
                    .env_remove("SOFTMAX_SITE")
                    .env_remove("SOFTMAX_API")
                    .env_remove("SOFTMAX_TOKEN")
                    .stdout(Stdio::piped());
                let mut child = command.spawn().unwrap();
                let lines: Vec<String> = BufReader::new(child.stdout.take().unwrap())
                    .lines()
                    .map(|l| l.unwrap())
                    .collect();
                let status = child.wait().unwrap();
                (status, lines)
            })
        }
    };

    let (status, lines) = run_cli("--no-browser").await.unwrap();
    assert!(status.success());
    assert_eq!(
        lines,
        vec![
            format!("{issuer}/device?user_code=RUST-1234"),
            "Code: RUST-1234".to_owned(),
            "Signed in to Softmax.".to_owned(),
        ]
    );

    let file = dir.join("credentials.yaml");
    assert_eq!(
        softmax_aide::credentials::read(&file, &server).as_deref(),
        Some("the-credential")
    );
    let saved = softmax_aide::credentials::read_session(&file, &server).unwrap();
    assert_eq!(saved.refresh_token.as_deref(), Some("the-refresh-token"));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&file).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    // Expire the saved token and verify `--refresh` rotates it silently.
    let expired = softmax_aide::credentials::OAuthSession {
        expires_at: Some(1_000),
        ..saved
    };
    softmax_aide::credentials::write_session(&file, &server, Some(&expired), false).unwrap();
    let (refresh_status, refresh_lines) = run_cli("--refresh").await.unwrap();
    assert!(refresh_status.success());
    assert_eq!(refresh_lines, vec!["Signed in to Softmax.".to_owned()]);
    assert_eq!(
        softmax_aide::credentials::read(&file, &server).as_deref(),
        Some("refreshed-cli-credential")
    );

    let (sign_out_status, _) = run_cli("--sign-out").await.unwrap();
    assert!(sign_out_status.success());
    assert_eq!(softmax_aide::credentials::read(&file, &server), None);
    let (bad_status, _) = run_cli("--elsewhere").await.unwrap();
    assert_eq!(bad_status.code(), Some(2));
    std::fs::remove_dir_all(dir).unwrap();
}
