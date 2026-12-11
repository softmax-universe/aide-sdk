//! The client against the test peer every AIDE 2 client is tested with
//! (`tests/system/cogent-peer.mjs`, described in `tests/system/README.md`):
//! the relay and the cogent in one Node process on a loopback port. The peer
//! is a protocol fixture, not a workspace: this says nothing about hosted
//! authentication or about what a model does.
//!
//! Needs Node 24 and `npm ci` at the repository root. It uses no network.

use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Child, ChildStdout, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde_json::{Value, json};
use softmax_aide::Endpoints;
use softmax_aide::aide::{
    self, Actuator, Aide, AideEpisode, AideError, App, ChatEvent, Connection, Coworld, Options,
    Role, Sensor, Socket,
};
use tokio::sync::mpsc::UnboundedReceiver;

/// The peer, as a child process.
struct Peer {
    child: Child,
    stdout: Option<BufReader<ChildStdout>>,
    port: u16,
}

impl Peer {
    /// Starts the peer with its default script, or with none.
    fn start(script: &str) -> Self {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
        assert!(
            root.join("node_modules/ws").exists(),
            "The test peer needs its packages: run `npm ci` in {}",
            root.display()
        );
        let mut child = Command::new("node")
            .arg(root.join("tests/system/cogent-peer.mjs"))
            .env("PEER_SCRIPT", script)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("the test peer needs Node 24 on the PATH");
        let mut stdout = BufReader::new(child.stdout.take().unwrap());
        let port = line(&mut stdout)["port"].as_u64();
        Self {
            child,
            stdout: Some(stdout),
            port: port.expect("the test peer prints its port first") as u16,
        }
    }

    /// Where the peer is. Only the API's address is used: the socket is
    /// opened under it.
    fn endpoints(&self) -> Endpoints {
        Endpoints {
            site: format!("http://127.0.0.1:{}", self.port),
            api: format!("http://127.0.0.1:{}/api/observatory", self.port),
        }
    }

    /// The peer's next line, read off the test's own thread.
    async fn line(&mut self) -> Value {
        let mut stdout = self.stdout.take().unwrap();
        let (stdout, value) = tokio::task::spawn_blocking(move || {
            let value = line(&mut stdout);
            (stdout, value)
        })
        .await
        .unwrap();
        self.stdout = Some(stdout);
        value
    }

    /// Ends the peer and returns its report.
    async fn report(mut self) -> Value {
        drop(self.child.stdin.take());
        let report = self.line().await;
        let _ = self.child.wait();
        report
    }
}

impl Drop for Peer {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn line(stdout: &mut BufReader<ChildStdout>) -> Value {
    let mut text = String::new();
    stdout.read_line(&mut text).unwrap();
    serde_json::from_str(&text).expect("the test peer exited: its reason is printed above")
}

fn invalid(message: &str) -> AideError {
    AideError::new("invalid", message)
}

/// The conventional test app (`tests/system/README.md`), written with this
/// client. It is driven through its own actuators, so it knows nothing of
/// the script.
fn start_test_app(
    endpoints: &Endpoints,
    credential: impl Fn() -> Option<String> + Send + Sync + 'static,
) -> Aide {
    let options = Options {
        app: App {
            id: "aide_test_app".into(),
            name: Some("AIDE test app".into()),
            version: None,
            kind: Some("test".into()),
        },
        coworld: Some(Coworld {
            id: "cow_test".into(),
            league: Some("league_test".into()),
        }),
        guide: Some(
            "A test app. Its sensors and actuators exist to exercise an AIDE 2 client.".into(),
        ),
        history: None,
    };
    let aide = aide::connect(endpoints, "ws_test", credential, options).unwrap();
    let chat = aide.chat();
    let integer = json!({ "type": "integer" });
    let interval = Duration::from_millis(100);

    let count = Arc::new(AtomicU64::new(0));
    let read = Arc::clone(&count);
    let counter = Sensor::new("counter", "A number the cogent sets with set_counter.")
        .value(
            json!({ "type": "object", "properties": { "count": integer }, "required": ["count"] }),
        )
        .state(
            interval,
            move || json!({ "count": read.load(Ordering::SeqCst) }),
        );
    let counter = aide.sensor(counter).unwrap();
    let clicks = Sensor::new(
        "clicks",
        "One event for each click the cogent asks for with click.",
    )
    .events(interval)
    .buffer(8);
    let clicks = aide.sensor(clicks).unwrap();
    let document = Sensor::new("document", "Some lines of a document.").pull(|args| async move {
        let whole = |key: &str| args.get(key).and_then(Value::as_u64).filter(|n| *n >= 1);
        match (whole("from"), whole("to")) {
            (Some(from), Some(to)) if from <= to => {
                let lines: Vec<String> = (from..=to).map(|n| format!("line {n}")).collect();
                Ok(json!({ "lines": lines }))
            }
            _ => Err(invalid(
                "from and to must be whole numbers with 1 <= from <= to.",
            )),
        }
    });
    aide.sensor(document).unwrap();
    let board = Sensor::new(
        "board",
        "The size of a board, pushed; one row of it, pulled.",
    )
    .state(interval, || json!({ "size": 3 }))
    .pull(|args| async move {
        match args.get("row").and_then(Value::as_u64) {
            Some(row @ 1..=3) => Ok(json!({ "row": row, "cells": [row, row * 2, row * 3] })),
            _ => Err(invalid("row must be 1, 2 or 3.")),
        }
    });
    aide.sensor(board).unwrap();
    let seen = chat.clone();
    let chat_seen = Sensor::new("chat_seen", "The chat as this app has it.").pull(move |_| {
        let chat = seen.snapshot();
        async move {
            let messages: Vec<Value> = chat.messages.iter().map(shown).collect();
            Ok(json!({ "messages": messages, "busy": chat.state.busy, "activity": chat.state.activity }))
        }
    });
    aide.sensor(chat_seen).unwrap();

    let echo = Actuator::new("echo", "Returns its arguments.", |args| async { Ok(args) });
    aide.actuator(echo).unwrap();
    let refuse = Actuator::new(
        "refuse",
        "Refuses with the kind asked for.",
        |args| async move {
            let kind = args.get("kind").and_then(Value::as_str).unwrap_or("failed");
            let refused = AideError::new(kind, format!("Refused as {kind}."));
            Err(match kind {
                "busy" => refused.with("retry_after_ms", 500),
                _ => refused,
            })
        },
    );
    aide.actuator(refuse).unwrap();
    let set_counter = Actuator::new("set_counter", "Sets the counter.", move |args| {
        let set = args.get("count").and_then(Value::as_u64);
        if let Some(set) = set {
            count.store(set, Ordering::SeqCst);
            counter.changed();
        }
        async move {
            set.map(|_| Value::Null)
                .ok_or_else(|| invalid("count must be a whole number."))
        }
    });
    aide.actuator(set_counter).unwrap();
    let clicked = AtomicU64::new(0);
    let click = Actuator::new("click", "Emits clicks.", move |args| {
        let times = args.get("times").and_then(Value::as_u64).unwrap_or(0);
        for _ in 0..times {
            clicks.emit(json!({ "n": clicked.fetch_add(1, Ordering::SeqCst) + 1 }));
        }
        async { Ok(Value::Null) }
    });
    aide.actuator(click).unwrap();
    let person = chat.clone();
    let say = Actuator::new("say", "Sends a chat message as the person.", move |args| {
        // Answered at once: the message is delivered, and delivered again,
        // behind the answer.
        let text = args.get("text").and_then(Value::as_str).unwrap_or("");
        drop(person.send(text, args.get("context").cloned()));
        async { Ok(Value::Null) }
    });
    aide.actuator(say).unwrap();
    let person = chat.clone();
    let cancel = Actuator::new(
        "cancel",
        "Cancels the cogent's work as the person.",
        move |_| {
            let person = person.clone();
            tokio::spawn(async move { person.cancel().await });
            async { Ok(Value::Null) }
        },
    );
    aide.actuator(cancel).unwrap();

    // A question from the cogent is answered by the person's next message.
    let mut events = chat.events();
    tokio::spawn(async move {
        while let Some(event) = events.recv().await {
            if let ChatEvent::Message(message) = event
                && message.role == Role::Cogent
                && message.asks
            {
                drop(chat.send(&format!("answer: {}", message.text), None));
            }
        }
    });
    aide
}

/// A message as `chat_seen` and the peer's report show it.
fn shown(message: &aide::Message) -> Value {
    let role = match message.role {
        Role::User => "user",
        Role::Cogent => "cogent",
    };
    let mut shown = json!({ "seq": message.seq, "role": role, "text": message.text });
    if message.asks {
        shown["asks"] = json!(true);
    }
    shown
}

async fn within<T>(what: &str, wait: impl Future<Output = T>) -> T {
    tokio::time::timeout(Duration::from_secs(10), wait)
        .await
        .unwrap_or_else(|_| panic!("waited 10 seconds for {what}"))
}

/// Waits until the link is as `wanted` says.
async fn connection(aide: &Aide, what: &str, wanted: impl Fn(&Connection) -> bool) -> Connection {
    let mut watch = aide.watch_connection();
    within(what, watch.wait_for(wanted)).await.unwrap().clone()
}

async fn next(events: &mut UnboundedReceiver<ChatEvent>) -> ChatEvent {
    within("a chat event", events.recv()).await.unwrap()
}

#[tokio::test]
async fn the_test_app_passes_the_peers_default_script() {
    let mut peer = Peer::start("default");
    // The first connection carries a credential the peer does not take; the
    // ones after it carry the right one.
    let asked = AtomicU64::new(0);
    let aide = start_test_app(&peer.endpoints(), move || {
        let first = asked.fetch_add(1, Ordering::SeqCst) == 0;
        Some(
            if first {
                "wrong-credential"
            } else {
                "test-credential"
            }
            .to_owned(),
        )
    });
    let chat = aide.chat();

    let done = tokio::time::timeout(Duration::from_secs(180), peer.line())
        .await
        .expect("the script did not end in 3 minutes");
    assert_eq!(done["done"], true, "{done}");
    let seen: Vec<Value> = chat.snapshot().messages.iter().map(shown).collect();
    aide.close().await;

    let report = peer.report().await;
    let failed: Vec<&Value> = report["steps"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|step| step["ok"] != true)
        .collect();
    assert!(failed.is_empty(), "these steps failed: {failed:#?}");
    assert_eq!(report["ok"], true);
    assert_eq!(report["steps"].as_array().unwrap().len(), 29);
    assert_eq!(report["refusedHandshakes"], 1);

    // The app's chat is the cogent's thread.
    let thread: Vec<Value> = report["thread"]["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|message| {
            let mut shown =
                json!({ "seq": message["seq"], "role": message["role"], "text": message["text"] });
            if message["asks"] == true {
                shown["asks"] = json!(true);
            }
            shown
        })
        .collect();
    assert!(!thread.is_empty());
    assert_eq!(seen, thread);

    for connection in report["connections"].as_array().unwrap() {
        assert_eq!(
            connection["path"],
            "/api/observatory/v2/workspaces/ws_test/aide/2/frontend"
        );
        // The relay's own closes, and the app's, which is a normal one. The
        // last socket may still be closing when the report is written.
        let code = &connection["closeCode"];
        let closes = [json!(1000), json!(1008), json!(1012), Value::Null];
        assert!(closes.contains(code), "{code}");
    }
}

#[tokio::test]
async fn two_apps_on_one_thread_and_what_the_script_does_not_reach() {
    let peer = Peer::start("none");
    let endpoints = peer.endpoints();
    let options = |history| Options {
        app: App::new("aide_rust_test"),
        history,
        ..Options::default()
    };
    let token = || Some("any-credential".to_owned());

    let first = aide::connect(&endpoints, "ws_test", token, options(None)).unwrap();
    let chat = first.chat();
    let mut events = chat.events();
    let ready = connection(&first, "the first app to be ready", |link| link.ready).await;
    assert_eq!(
        ready,
        Connection {
            socket: Socket::Bound,
            present: true,
            ready: true,
            workspace: None,
            error: None,
            episode: None,
        }
    );
    assert_eq!(
        next(&mut events).await,
        ChatEvent::Thread("thread_test".into())
    );

    // Messages are delivered in the order they were sent, and come back as
    // messages of the thread.
    let one = chat.send("One", Some(json!({ "screen": "title" })));
    let two = chat.send("Two", None);
    assert_eq!(two.await.unwrap().seq, 2);
    assert_eq!(one.await.unwrap().thread, "thread_test");
    for (seq, text) in [(1, "One"), (2, "Two")] {
        let ChatEvent::Message(message) = next(&mut events).await else {
            panic!("expected message {seq}");
        };
        assert_eq!(
            (message.seq, message.role, message.text.as_str()),
            (seq, Role::User, text)
        );
        assert!(!message.asks && !message.at.is_empty());
    }
    assert!(!chat.cancel().await.unwrap(), "the cogent was not working");

    // What cannot be sent is refused here, and the connection is still good.
    let refused = chat.send("x", Some(json!("not an object"))).await;
    assert!(refused.unwrap_err().is("invalid"));
    let too_large = chat.send(&"x".repeat(1024 * 1024), None).await;
    assert!(too_large.unwrap_err().is("too_large"));

    // A second app joins the thread and reads only the newest of what was
    // said before; what is said from then on is a message for both.
    let second = aide::connect(&endpoints, "ws_other", token, options(Some(1))).unwrap();
    let mut heard = second.chat().events();
    assert_eq!(
        next(&mut heard).await,
        ChatEvent::Thread("thread_test".into())
    );
    let ChatEvent::History(before) = next(&mut heard).await else {
        panic!("expected the history");
    };
    assert_eq!(before.len(), 1);
    assert_eq!((before[0].seq, before[0].text.as_str()), (2, "Two"));
    assert_eq!(chat.send("Three", None).await.unwrap().seq, 3);
    for events in [&mut events, &mut heard] {
        let ChatEvent::Message(message) = next(events).await else {
            panic!("expected message 3");
        };
        assert_eq!(message.text, "Three");
    }
    assert_eq!(second.chat().snapshot().messages.len(), 2);

    // A registration made after the cogent answered is sent by itself, and
    // names are checked where they are given.
    let late = Sensor::new("late", "Registered after the hello.").pull(|_| async { Ok(json!(1)) });
    let late = second.sensor(late).unwrap();
    let again = Sensor::new("late", "The same name.").events(Duration::from_secs(1));
    assert!(second.sensor(again).unwrap_err().is("invalid"));
    let nothing = Sensor::new("nothing", "Neither pushed nor pulled.");
    assert!(second.sensor(nothing).unwrap_err().is("invalid"));
    let unnamed = Actuator::new("Bad-Name", "Not a name.", |_| async { Ok(Value::Null) });
    assert!(second.actuator(unnamed).unwrap_err().is("invalid"));
    let no_app = aide::connect(&endpoints, "ws_test", token, Options::default());
    assert!(no_app.is_err_and(|error| error.is("invalid")));

    // With no credential there is nothing to connect with: the client stops.
    let signed_out = aide::connect(&endpoints, "ws_test", || None, options(None)).unwrap();
    let stopped = connection(&signed_out, "the client to stop", |link| {
        link.socket == Socket::Closed
    })
    .await;
    assert!(stopped.error.is_some_and(|error| error.is("unauthorized")));
    let unsent = signed_out.chat().send("Nobody hears this", None).await;
    assert!(unsent.unwrap_err().is("transport_unavailable"));

    // Closing ends the client; a message sent after it is not delivered.
    let mut closing = first.watch_connection();
    first.close().await;
    assert_eq!(closing.borrow_and_update().socket, Socket::Closed);
    assert!(chat.send("Too late", None).await.is_err());

    // Give the late registration's hello time to arrive before the report.
    tokio::time::sleep(Duration::from_millis(300)).await;
    late.remove();
    tokio::time::sleep(Duration::from_millis(300)).await;
    second.close().await;
    let report = peer.report().await;
    assert_eq!(report["effects"], 3, "three messages, each taken once");
    let hellos: Vec<Vec<&str>> = report["received"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|entry| entry["connection"] == 1 && entry["frame"]["method"] == "hello")
        .map(|entry| {
            let sensors = entry["frame"]["params"]["sensors"].as_array().unwrap();
            sensors
                .iter()
                .map(|sensor| sensor["name"].as_str().unwrap())
                .collect()
        })
        .collect();
    assert_eq!(hellos, [vec![], vec!["late"], vec![]]);
    let first_hello = &report["connections"][0]["hello"];
    assert_eq!(first_hello["app"], json!({ "id": "aide_rust_test" }));
    assert!(first_hello.get("coworld").is_none() && first_hello.get("guide").is_none());
    assert_eq!(report["connections"][0]["token"], "any-credential");
}

#[tokio::test]
#[allow(clippy::result_large_err)]
async fn hello_result_episode_lifecycle_and_validation() {
    use futures_util::{SinkExt, StreamExt};
    use std::sync::Mutex;
    use tokio::net::TcpListener;
    use tokio::sync::mpsc;
    use tokio_tungstenite::tungstenite::http::HeaderValue;
    use tokio_tungstenite::tungstenite::http::header::SEC_WEBSOCKET_PROTOCOL;
    use tokio_tungstenite::tungstenite::{Message as WsMessage, Utf8Bytes};

    enum Action {
        SetEpisode(Option<Value>),
        Presence(bool),
        CloseSocket,
    }

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let next_episode = Arc::new(Mutex::new(Some(json!({
        "appId": "light-vs-dark",
        "traceId": "trc_rust_1",
        "otelTraceId": "0123456789abcdef0123456789abcdef"
    }))));
    let (action_tx, mut action_rx) = mpsc::unbounded_channel::<Action>();

    let ep_state = Arc::clone(&next_episode);
    let server = tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let mut ws = tokio_tungstenite::accept_hdr_async(
                stream,
                |_req: &tokio_tungstenite::tungstenite::handshake::server::Request,
                 mut resp: tokio_tungstenite::tungstenite::handshake::server::Response| {
                    resp.headers_mut().insert(
                        SEC_WEBSOCKET_PROTOCOL,
                        HeaderValue::from_static("aide.2"),
                    );
                    Ok(resp)
                },
            )
            .await
            .unwrap();
            // Auth frame
            let _ = ws.next().await;
            let binding = json!({
                "binding": { "frontend_id": "f1", "version": "2", "max_message_bytes": 1048576 }
            })
            .to_string();
            ws.send(WsMessage::Text(Utf8Bytes::from(binding)))
                .await
                .unwrap();
            let presence = json!({
                "jsonrpc": "2.0",
                "id": "p0",
                "method": "aide.presence",
                "params": { "present": true }
            })
            .to_string();
            ws.send(WsMessage::Text(Utf8Bytes::from(presence)))
                .await
                .unwrap();

            loop {
                tokio::select! {
                    action = action_rx.recv() => match action {
                        Some(Action::SetEpisode(ep)) => {
                            *ep_state.lock().unwrap() = ep;
                        }
                        Some(Action::Presence(present)) => {
                            let frame = json!({
                                "jsonrpc": "2.0",
                                "id": "p_next",
                                "method": "aide.presence",
                                "params": { "present": present }
                            })
                            .to_string();
                            if ws.send(WsMessage::Text(Utf8Bytes::from(frame))).await.is_err() {
                                break;
                            }
                        }
                        Some(Action::CloseSocket) => {
                            let _ = ws.close(None).await;
                            break;
                        }
                        None => return,
                    },
                    msg = ws.next() => match msg {
                        Some(Ok(WsMessage::Text(text))) => {
                            let frame: Value = serde_json::from_str(&text).unwrap();
                            let id = frame["id"].clone();
                            match frame["method"].as_str() {
                                Some("hello") => {
                                    let mut result = json!({
                                        "chat": { "thread": "thread_ep", "last_seq": 0, "busy": false }
                                    });
                                    if let Some(ep) = ep_state.lock().unwrap().clone() {
                                        result["episode"] = ep;
                                    }
                                    let reply = json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string();
                                    let _ = ws.send(WsMessage::Text(Utf8Bytes::from(reply))).await;
                                }
                                Some("chat.history") => {
                                    let reply = json!({
                                        "jsonrpc": "2.0",
                                        "id": id,
                                        "result": { "thread": "thread_ep", "messages": [], "more": false, "busy": false }
                                    })
                                    .to_string();
                                    let _ = ws.send(WsMessage::Text(Utf8Bytes::from(reply))).await;
                                }
                                _ => {}
                            }
                        }
                        Some(Ok(WsMessage::Close(_))) | Some(Err(_)) | None => break,
                        Some(Ok(_)) => {}
                    }
                }
            }
        }
    });

    let endpoints = Endpoints {
        site: format!("http://127.0.0.1:{port}"),
        api: format!("http://127.0.0.1:{port}/api/observatory"),
    };
    let aide = aide::connect(
        &endpoints,
        "ws_ep",
        || Some("token".to_owned()),
        Options {
            app: App::new("light_vs_dark"),
            ..Options::default()
        },
    )
    .unwrap();

    // (a) Valid episode with otelTraceId.
    let c = connection(&aide, "episode with otelTraceId", |c| {
        c.ready && c.episode.is_some()
    })
    .await;
    assert_eq!(
        c.episode,
        Some(AideEpisode {
            app_id: "light-vs-dark".into(),
            trace_id: "trc_rust_1".into(),
            otel_trace_id: Some("0123456789abcdef0123456789abcdef".into()),
        })
    );

    // (b) Valid episode without otelTraceId.
    action_tx
        .send(Action::SetEpisode(Some(json!({
            "appId": "light-vs-dark",
            "traceId": "trc_rust_2"
        }))))
        .unwrap();
    action_tx.send(Action::Presence(true)).unwrap();
    let c = connection(&aide, "episode without otelTraceId", |c| {
        c.episode
            .as_ref()
            .is_some_and(|e| e.trace_id == "trc_rust_2")
    })
    .await;
    assert_eq!(
        c.episode,
        Some(AideEpisode {
            app_id: "light-vs-dark".into(),
            trace_id: "trc_rust_2".into(),
            otel_trace_id: None,
        })
    );

    // (d) Malformed episodes safely ignored without failing hello.
    for bad in [
        json!({
            "appId": "light-vs-dark",
            "traceId": "trc_bad",
            "otelTraceId": "00000000000000000000000000000000"
        }),
        json!({
            "appId": "light vs dark",
            "traceId": "trc_bad"
        }),
        json!({
            "appId": "light-vs-dark",
            "traceId": "trc_bad",
            "otelTraceId": "NOT_VALID_HEX"
        }),
    ] {
        action_tx.send(Action::SetEpisode(Some(bad))).unwrap();
        action_tx.send(Action::Presence(true)).unwrap();
        let c = connection(&aide, "malformed episode ignored", |c| {
            c.ready && c.episode.is_none()
        })
        .await;
        assert!(c.ready && c.episode.is_none());
    }

    // Restore valid episode, then test (e) presence loss + disconnect & reconnect with (c) omitted episode.
    action_tx
        .send(Action::SetEpisode(Some(json!({
            "appId": "light-vs-dark",
            "traceId": "trc_rust_3"
        }))))
        .unwrap();
    action_tx.send(Action::Presence(true)).unwrap();
    let _ = connection(&aide, "episode restored", |c| {
        c.episode
            .as_ref()
            .is_some_and(|e| e.trace_id == "trc_rust_3")
    })
    .await;

    action_tx.send(Action::Presence(false)).unwrap();
    let c = connection(&aide, "episode cleared on presence false", |c| {
        !c.present && c.episode.is_none()
    })
    .await;
    assert!(c.episode.is_none());

    action_tx.send(Action::Presence(true)).unwrap();
    let _ = connection(&aide, "episode restored after presence true", |c| {
        c.ready && c.episode.is_some()
    })
    .await;

    // Disconnect and reconnect with omitted episode (0.6.0 backwards compatibility).
    action_tx.send(Action::SetEpisode(None)).unwrap();
    action_tx.send(Action::CloseSocket).unwrap();
    let c = connection(&aide, "episode cleared on disconnect", |c| {
        c.socket == Socket::Connecting && c.episode.is_none()
    })
    .await;
    assert!(c.episode.is_none());
    aide.reconnect();
    let c = connection(&aide, "ready without episode after reconnect", |c| {
        c.socket == Socket::Bound && c.ready
    })
    .await;
    assert_eq!(c.episode, None);

    drop(action_tx);
    aide.close().await;
    server.abort();
}
