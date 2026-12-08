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

/// The loopback callback of the sign-in page `url`.
fn callback_of(url: &str, platform: &Platform) -> String {
    let url = reqwest::Url::parse(url).unwrap();
    assert_eq!(url.port(), Some(platform.port));
    assert_eq!(url.path(), "/cli-auth");
    let (_, callback) = url
        .query_pairs()
        .find(|(name, _)| name == "callback")
        .expect("the sign-in page is told where to send the code");
    assert!(callback.starts_with("http://127.0.0.1:"));
    callback.into_owned()
}

#[tokio::test]
async fn the_browser_callback_exchanges_its_code_for_the_credential() {
    let platform = Platform::start(&[(
        "POST /credentials/auth-codes/exchange",
        200,
        json!({ "token": "the-credential" }),
    )])
    .await;
    let http = reqwest::Client::new();
    let endpoints = platform.endpoints();
    let (opened, url) = tokio::sync::oneshot::channel();
    let sign_in = sign_in::browser_sign_in(&http, &endpoints, move |url| {
        let _ = opened.send(url.to_owned());
    });
    let browser = async {
        let callback = callback_of(&url.await.unwrap(), &platform);
        // Another page guessing at the port, without this sign-in's state.
        let forged = reqwest::Url::parse(&callback).unwrap();
        let forged = format!(
            "http://127.0.0.1:{}/callback?state=guess&code=forged",
            forged.port().unwrap()
        );
        assert_eq!(http.get(forged).send().await.unwrap().status(), 404);
        // Softmax's redirect. The code arrives padded by a careless copy.
        let page = http
            .get(format!("{callback}&code=%20one-time%20"))
            .send()
            .await
            .unwrap();
        assert_eq!(page.status(), 200);
        page.text().await.unwrap()
    };
    let (token, page) = tokio::join!(sign_in, browser);
    assert_eq!(token.unwrap(), "the-credential");
    assert!(page.contains("Signed in to Softmax"), "{page}");
    // Only the real code was exchanged, and without any credential.
    assert_eq!(
        platform.seen(),
        [Seen {
            call: "POST /credentials/auth-codes/exchange".into(),
            authorization: None,
            body: json!({ "code": "one-time" }),
        }]
    );
}

#[tokio::test]
async fn a_spent_code_fails_the_sign_in_and_tells_the_browser() {
    let platform = Platform::start(&[(
        "POST /credentials/auth-codes/exchange",
        410,
        json!({ "detail": "Gone" }),
    )])
    .await;
    let http = reqwest::Client::new();
    let endpoints = platform.endpoints();
    let (opened, url) = tokio::sync::oneshot::channel();
    let sign_in = sign_in::browser_sign_in(&http, &endpoints, move |url| {
        let _ = opened.send(url.to_owned());
    });
    let browser = async {
        let callback = callback_of(&url.await.unwrap(), &platform);
        let page = http.get(format!("{callback}&code=spent")).send().await;
        page.unwrap().text().await.unwrap()
    };
    let (token, page) = tokio::join!(sign_in, browser);
    match token {
        Err(Error::Other(why)) => assert!(why.contains("already used or has expired"), "{why}"),
        other => panic!("expected a failed sign-in, got {other:?}"),
    }
    assert!(page.contains("Sign-in failed"), "{page}");
}

#[test]
fn a_credential_is_filed_under_the_server_the_softmax_command_names() {
    let endpoints = Endpoints::for_server("https://softmax.example/api/");
    assert_eq!(endpoints.site, "https://softmax.example");
    assert_eq!(endpoints.api, "https://softmax.example/api/observatory");
    assert_eq!(endpoints.server(), "https://softmax.example/api");
}

/// `softmax-sign-in`, as a Nim or Qt program runs it: the sign-in page on its
/// first line, the credential in the shared file, and exit 0.
#[tokio::test]
async fn the_sign_in_program_saves_the_credential_every_client_reads() {
    use std::io::{BufRead, BufReader};
    use std::process::{Command, Stdio};

    let platform = Platform::start(&[(
        "POST /credentials/auth-codes/exchange",
        200,
        json!({ "token": "the-credential" }),
    )])
    .await;
    let server = format!("http://127.0.0.1:{}/api", platform.port);
    let dir = std::env::temp_dir().join(format!("softmax-sign-in-{}", std::process::id()));
    let program = |arg: &str| {
        let mut command = Command::new(env!("CARGO_BIN_EXE_softmax-sign-in"));
        command
            .arg(arg)
            .env("SOFTMAX_API_URL", &server)
            .env("SOFTMAX_CONFIG_DIR", &dir)
            .env_remove("SOFTMAX_SITE")
            .env_remove("SOFTMAX_API")
            .env_remove("SOFTMAX_TOKEN")
            .stdout(Stdio::piped());
        command
    };
    let mut child = program("--no-browser").spawn().unwrap();
    let mut said = BufReader::new(child.stdout.take().unwrap()).lines();
    let callback = callback_of(&said.next().unwrap().unwrap(), &platform);
    let page = reqwest::get(format!("{callback}&code=one-time"))
        .await
        .unwrap();
    assert!(page.text().await.unwrap().contains("Signed in to Softmax"));
    assert_eq!(said.next().unwrap().unwrap(), "Signed in to Softmax.");
    assert!(child.wait().unwrap().success());

    let file = dir.join("credentials.yaml");
    let saved = softmax_aide::credentials::read(&file, &server);
    assert_eq!(saved.as_deref(), Some("the-credential"));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&file).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }
    assert!(program("--sign-out").status().unwrap().success());
    assert_eq!(softmax_aide::credentials::read(&file, &server), None);
    assert_eq!(program("--elsewhere").status().unwrap().code(), Some(2));
    std::fs::remove_dir_all(dir).unwrap();
}
