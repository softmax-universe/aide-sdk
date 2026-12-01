//! The client against the scripted relay the TypeScript SDK's system test uses
//! (`tests/system/relay-peer.mjs`). The peer fetches the contract softmax.com
//! publishes when it starts, validates every frame it is sent against it and
//! exits on one outside it, so a request or an answer this client builds
//! wrongly fails here, as does one the contract has since changed.
//!
//! Needs Node 24, `npm ci` at the repository root, and the network (or
//! `AIDE_CONTRACT` naming a contract file).

use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Child, ChildStdout, Command, Stdio};
use std::time::Duration;

use serde_json::{Value, json};
use softmax_aide::Endpoints;
use softmax_aide::aide::{self, Aide, Incoming, RpcError, Scope};
use tokio::sync::mpsc::UnboundedReceiver;

const TOKEN: &str = "test-credential";
const WORKSPACE: &str = "58bda2da-38b3-4d5e-9f3a-0c1d2e3f4a5b";
const SESSION: &str = "example-session";

/// The scripted relay, as a child process.
struct Peer {
    child: Child,
    stdout: BufReader<ChildStdout>,
    port: u16,
}

impl Peer {
    fn start() -> Self {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
        assert!(
            root.join("node_modules/ws").exists(),
            "The scripted relay needs its packages: run `npm ci` in {}",
            root.display()
        );
        let mut child = Command::new("node")
            .arg(root.join("tests/system/relay-peer.mjs"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("the scripted relay needs Node 24 on the PATH");
        let mut stdout = BufReader::new(child.stdout.take().unwrap());
        let port = line(&mut stdout)["port"]
            .as_u64()
            .expect("the scripted relay prints its port first");
        Self {
            child,
            stdout,
            port: port as u16,
        }
    }

    fn endpoints(&self) -> Endpoints {
        Endpoints {
            site: format!("http://127.0.0.1:{}", self.port),
            api: format!("http://127.0.0.1:{}/api/observatory", self.port),
        }
    }

    /// Ends the script and returns what the relay saw.
    fn report(mut self) -> Value {
        drop(self.child.stdin.take());
        let report = line(&mut self.stdout);
        assert!(self.child.wait().unwrap().success());
        report
    }
}

impl Drop for Peer {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// The relay's next line. It prints none when it has exited on a frame
/// outside the contract or the script; its reason is on standard error.
fn line(stdout: &mut BufReader<ChildStdout>) -> Value {
    let mut text = String::new();
    stdout.read_line(&mut text).unwrap();
    serde_json::from_str(&text)
        .expect("the scripted relay exited: its reason is printed above this failure")
}

async fn next(events: &mut UnboundedReceiver<Incoming>) -> Incoming {
    tokio::time::timeout(Duration::from_secs(10), events.recv())
        .await
        .expect("the relay sent nothing for 10 seconds")
        .expect("the connection task ended without saying so")
}

async fn notification(events: &mut UnboundedReceiver<Incoming>) -> (String, Value) {
    match next(events).await {
        Incoming::Notification { method, params } => (method, params),
        other => panic!("expected a notification, got {other:?}"),
    }
}

async fn request(events: &mut UnboundedReceiver<Incoming>, expected: &str) -> (Value, Value) {
    match next(events).await {
        Incoming::Request { id, method, params } if method == expected => (id, params),
        other => panic!("expected the request {expected}, got {other:?}"),
    }
}

/// A fresh binding: the backend is announced, and the relay asks for a
/// browser snapshot, which this client doesn't offer.
async fn bind(peer: &Peer) -> (Aide, UnboundedReceiver<Incoming>) {
    let (aide, mut events) = aide::connect(&peer.endpoints(), TOKEN, WORKSPACE)
        .await
        .expect("the relay binds every handshake after the first");
    assert_eq!(
        notification(&mut events).await,
        ("aide.presence".to_owned(), json!({ "present": true }))
    );
    let (id, _) = request(&mut events, "browser.snapshot").await;
    aide.reply(id, Err(RpcError::unsupported("browser.snapshot")));
    (aide, events)
}

fn refusal(kind: &str, message: &str) -> RpcError {
    RpcError {
        code: -32000,
        message: message.to_owned(),
        kind: Some(kind.to_owned()),
        retry_after_ms: None,
        reason: None,
        until: None,
    }
}

#[tokio::test]
async fn the_client_keeps_the_contract_with_the_scripted_relay() {
    let peer = Peer::start();
    let scope = Scope::Coworld {
        coworld: "example-coworld".into(),
        league: "example-league".into(),
    };

    // A refused handshake is an error, not a hang or a panic.
    assert!(
        aide::connect(&peer.endpoints(), TOKEN, WORKSPACE)
            .await
            .is_err()
    );
    let (aide, mut events) = bind(&peer).await;

    // The relay commits the send and closes before answering: the outcome is
    // unknown, and the connection says it ended.
    let send_id = uuid::Uuid::new_v4().to_string();
    let lost = aide
        .chat_send(&send_id, SESSION, "Hello", json!({}))
        .await
        .unwrap_err();
    assert!(lost.is("closed"), "{lost:?}");
    assert!(matches!(next(&mut events).await, Incoming::Closed(_)));

    // On the next binding the relay asks a question and offers a policy.
    let (aide, mut events) = bind(&peer).await;
    let (question_id, question) = request(&mut events, "clarification.request").await;
    assert_eq!(
        question,
        json!({ "prompt": "Which league?", "scope": scope.to_json() })
    );
    aide.reply(question_id.clone(), Ok(json!({ "accepted": true })));
    let (policy_id, policy) = request(&mut events, "policy.create").await;
    assert_eq!(policy["name"], "collector");
    aide.reply(policy_id, Err(refusal("forbidden", "Declined")));
    // This client holds no policies: it has none to update or to list.
    let (update_id, update) = request(&mut events, "policy.update").await;
    assert_eq!(update["blob"]["text"], "pass again");
    aide.reply(update_id, Err(refusal("not_found", "No such policy")));
    let (list_id, list) = request(&mut events, "policy.list").await;
    assert_eq!(list, json!({ "scope": scope.to_json() }));
    aide.reply(list_id, Ok(json!({ "items": [] })));

    // The same id again recovers the receipt of the send whose answer was lost.
    let receipt = aide
        .chat_send(&send_id, SESSION, "Hello", json!({}))
        .await
        .unwrap();
    assert_eq!(
        receipt,
        json!({ "accepted": true, "session_id": SESSION, "request_id": send_id })
    );
    // The cogent's reply follows as notifications.
    let (method, reply) = notification(&mut events).await;
    assert_eq!(method, "chat.message");
    assert_eq!(reply["request_id"], send_id);
    assert_eq!(
        reply["message"],
        json!({ "role": "assistant", "content": "Hello back." })
    );
    assert_eq!(
        notification(&mut events).await,
        (
            "chat.finished".to_owned(),
            json!({ "session_id": SESSION, "request_id": send_id, "status": "completed" })
        )
    );
    assert_eq!(
        aide.clarification_response(
            question_id.as_str().unwrap(),
            "The autumn league.",
            &question["scope"]
        )
        .await
        .unwrap(),
        json!({ "applied": true })
    );
    assert_eq!(
        aide.register_client_guide("What this client is.")
            .await
            .unwrap(),
        json!({ "data": { "registered": true } })
    );

    // A starting workspace refuses with how long to wait. The backend's
    // return releases the wait, and the same id is answered.
    let event_id = uuid::Uuid::new_v4().to_string();
    let event = json!({ "scope": scope.to_json(), "data": { "kind": "panel.opened" } });
    let starting = aide
        .call_as(&event_id, "surface.event", event.clone())
        .await
        .unwrap_err();
    assert!(starting.is("starting"), "{starting:?}");
    assert_eq!(starting.retry_after_ms, Some(2000));
    assert_eq!(
        notification(&mut events).await,
        ("aide.presence".to_owned(), json!({ "present": false }))
    );
    assert_eq!(
        notification(&mut events).await,
        ("aide.presence".to_owned(), json!({ "present": true }))
    );
    assert_eq!(
        aide.call_as(&event_id, "surface.event", event)
            .await
            .unwrap(),
        json!({ "data": { "seen": "panel.opened" } })
    );
    assert_eq!(
        aide.surface_event(&scope, json!({ "kind": "panel.closed" }))
            .await
            .unwrap(),
        json!({ "data": { "seen": "panel.closed" } })
    );

    // Records from a newer relay keep the fields this client doesn't know.
    for resource in ["tasks", "goals"] {
        let page = aide.state_list(resource, &scope).await.unwrap();
        assert_eq!(page["resource"], resource);
        let item = &page["items"][0];
        assert_eq!(item["future_data"], json!({ "notes": ["unchanged"] }));
        let (method, changed) = notification(&mut events).await;
        assert_eq!(method, "state.changed");
        assert_eq!(changed["change"], "upsert");
        assert_eq!(&changed["item"], item);
    }

    // The remaining requests, each validated by the relay as it arrives.
    let open_id = uuid::Uuid::new_v4().to_string();
    let session = aide
        .session_open(&open_id, &scope, "native-test", "native")
        .await
        .unwrap();
    assert_eq!(session["id"], SESSION);
    assert_eq!(session["scope"], scope.to_json());
    assert_eq!(
        aide.state_get("sessions", SESSION).await.unwrap()["item"],
        session
    );
    // The newest page comes newest first; reading forward, oldest first.
    let newest = aide.chat_history(SESSION, None, 50).await.unwrap();
    assert_eq!(newest.len(), 2);
    assert_eq!(newest[0], reply);
    assert_eq!(newest[1]["message"]["role"], "user");
    assert_eq!(
        aide.chat_history(SESSION, Some(1), 50).await.unwrap(),
        std::slice::from_ref(&reply)
    );
    assert!(
        aide.chat_history(SESSION, Some(2), 50)
            .await
            .unwrap()
            .is_empty()
    );
    let progress = aide.chat_events(SESSION, &send_id, (0, 0)).await.unwrap();
    assert_eq!(progress["done"], true);
    assert_eq!(progress["next"], json!({ "attempt": 0, "seq": 0 }));
    assert_eq!(
        aide.task_cancel("urgent").await.unwrap(),
        json!({ "requested": true })
    );
    let pending_id = uuid::Uuid::new_v4().to_string();
    for answered in [
        aide.approve(SESSION, &pending_id, true).await,
        aide.approve(SESSION, &pending_id, false).await,
        aide.answer_pending(SESSION, &pending_id, "Yes").await,
    ] {
        assert_eq!(answered.unwrap(), json!({ "applied": true }));
    }

    // A refusal keeps its kind.
    let paused = aide.chat_cancel(SESSION, &send_id).await.unwrap_err();
    assert!(paused.is("paused"), "{paused:?}");

    // A frame over the binding's limit is refused here: the relay would
    // close the connection on it.
    let oversized = "x".repeat(1024 * 1024);
    let too_large = aide
        .chat_send(
            &uuid::Uuid::new_v4().to_string(),
            SESSION,
            &oversized,
            json!({}),
        )
        .await
        .unwrap_err();
    assert!(too_large.is("too_large"), "{too_large:?}");
    // The connection is still good after it.
    aide.task_cancel("urgent").await.unwrap();

    drop(aide);
    assert!(matches!(next(&mut events).await, Incoming::Closed(_)));

    let report = peer.report();
    assert_eq!(report["handshakes"], 3);
    assert_eq!(report["bindings"], 2);
    assert_eq!(report["effects"], 1, "one send, committed once");
    let sends = report["requests"].as_array().unwrap();
    assert_eq!(sends.len(), 2);
    assert_eq!(sends[0], sends[1], "the repeat is the same request");
    let attempts = report["wakeAttempts"].as_array().unwrap();
    assert_eq!(attempts[0], attempts[1], "the repeat is the same request");
    assert_eq!(
        report["answered"],
        json!({
            "snapshot": true, "question": true, "policy": true,
            "policyUpdate": true, "policyList": true
        })
    );
    assert_eq!(
        report["policyAnswers"],
        json!({
            "policy.create": { "error": {
                "code": -32000, "message": "Declined", "data": { "code": "forbidden" }
            } },
            "policy.update": { "error": {
                "code": -32000, "message": "No such policy", "data": { "code": "not_found" }
            } },
            "policy.list": { "result": { "items": [] } },
        })
    );
    for connection in report["connections"].as_array().unwrap() {
        assert_eq!(
            connection["path"],
            format!("/api/observatory/v2/workspaces/{WORKSPACE}/aide/1.0.0/frontend")
        );
        assert_eq!(connection["authorization"], format!("Bearer {TOKEN}"));
        assert_eq!(connection["credential"], "header");
        assert_eq!(connection["subprotocol"], "aide.1.0.0");
    }
}
