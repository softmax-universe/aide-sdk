//! The frontend side of AIDE 1.0.0: one WebSocket to the workspace's relay,
//! carrying JSON-RPC 2.0 both ways.
//!
//! The connection is a task that owns the socket. [`Aide`] sends it requests
//! and waits for their answers; everything the workspace starts itself
//! (notifications, and requests it makes of the frontend) comes out of the
//! [`Incoming`] channel. The task never reconnects: when the socket ends it
//! says so with [`Incoming::Closed`] and the owner opens a new one, then
//! reads state again, because AIDE doesn't replay notifications.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::http::header::{AUTHORIZATION, SEC_WEBSOCKET_PROTOCOL};
use tokio_tungstenite::tungstenite::{Message, Utf8Bytes};
use tokio_tungstenite::{Connector, MaybeTlsStream, WebSocketStream};

use crate::{Endpoints, Error};

const SUBPROTOCOL: &str = "aide.1.0.0";
/// The relay expires a request after 30 seconds; a little longer here so its
/// own answer wins when both would fire.
const CALL_TIMEOUT: Duration = Duration::from_secs(35);
/// A socket can die without a close ever arriving. Pinging finds that out.
const PING_EVERY: Duration = Duration::from_secs(20);
const DEAD_AFTER: Duration = Duration::from_secs(60);
/// The contract's message limit, for a binding frame that names none.
const DEFAULT_MAX_MESSAGE_BYTES: usize = 1024 * 1024;

type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;
/// The callers waiting on an answer, by request id.
type Pending = HashMap<String, oneshot::Sender<Result<Value, RpcError>>>;

/// Where a session, and everything said in it, belongs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Scope {
    Workspace,
    Coworld { coworld: String, league: String },
}

impl Scope {
    pub fn to_json(&self) -> Value {
        match self {
            Self::Workspace => json!({ "scope": "workspace", "coworld": null, "league": null }),
            Self::Coworld { coworld, league } => {
                json!({ "scope": "coworld", "coworld": coworld, "league": league })
            }
        }
    }
}

/// A refused or failed request.
#[derive(Clone, Debug, thiserror::Error)]
#[error("{message}")]
pub struct RpcError {
    pub code: i64,
    pub message: String,
    /// `error.data.code`: `unsupported`, `starting`, `forbidden` and so on,
    /// or `closed` / `timeout` for the two this client raises itself.
    pub kind: Option<String>,
    pub retry_after_ms: Option<u64>,
    /// With `inference_unavailable`: the class of what stops model work
    /// (`budget_exhausted`, `rate_limited` and so on), when AIDE knows it.
    pub reason: Option<String>,
    /// With `inference_unavailable`: when model work may start again.
    pub until: Option<String>,
}

impl RpcError {
    fn local(kind: &str, message: &str) -> Self {
        Self {
            code: -32000,
            message: message.to_owned(),
            kind: Some(kind.to_owned()),
            retry_after_ms: None,
            reason: None,
            until: None,
        }
    }

    /// The answer for a request this frontend doesn't take.
    pub fn unsupported(method: &str) -> Self {
        Self::local(
            "unsupported",
            &format!("This client doesn't support {method}."),
        )
    }

    pub fn is(&self, kind: &str) -> bool {
        self.kind.as_deref() == Some(kind)
    }

    fn from_json(error: &Value) -> Self {
        let data = error.get("data");
        let text = |key: &str| data.and_then(|data| data.get(key)?.as_str().map(str::to_owned));
        Self {
            code: error.get("code").and_then(Value::as_i64).unwrap_or(-32603),
            message: error
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("The workspace refused the request")
                .to_owned(),
            kind: text("code"),
            retry_after_ms: data.and_then(|data| data.get("retry_after_ms")?.as_u64()),
            reason: text("reason"),
            until: text("until"),
        }
    }

    fn to_json(&self) -> Value {
        match &self.kind {
            Some(kind) => {
                json!({ "code": self.code, "message": self.message, "data": { "code": kind } })
            }
            None => json!({ "code": self.code, "message": self.message }),
        }
    }
}

/// What arrives without being asked for.
#[derive(Debug)]
pub enum Incoming {
    Notification {
        method: String,
        params: Value,
    },
    /// A request the workspace makes of this frontend. Answer it with
    /// [`Aide::reply`], or it expires.
    Request {
        id: Value,
        method: String,
        params: Value,
    },
    /// The connection ended, and why. Always the last thing sent.
    Closed(String),
}

enum Outgoing {
    Call {
        id: String,
        /// The whole JSON-RPC request, serialized.
        frame: String,
        reply: oneshot::Sender<Result<Value, RpcError>>,
    },
    Reply {
        id: Value,
        result: Result<Value, RpcError>,
    },
}

/// A live connection. Dropping every clone closes it.
#[derive(Clone)]
pub struct Aide {
    tx: mpsc::UnboundedSender<Outgoing>,
    /// The largest message the relay takes, from its binding frame.
    max_message_bytes: usize,
}

/// Opens the frontend connection to `workspace_id` as the account `token`
/// belongs to. Returns once the relay has bound the connection.
pub async fn connect(
    endpoints: &Endpoints,
    token: &str,
    workspace_id: &str,
) -> Result<(Aide, mpsc::UnboundedReceiver<Incoming>), Error> {
    let url = endpoints
        .route(&format!(
            "/v2/workspaces/{}/aide/1.0.0/frontend",
            crate::id_segment(workspace_id)?
        ))
        .replacen("http", "ws", 1);
    let mut request = url
        .into_client_request()
        .map_err(|e| Error::Other(format!("Bad workspace address: {e}")))?;
    let bearer = HeaderValue::from_str(&format!("Bearer {token}"))
        .map_err(|_| Error::Other("The stored Softmax credential isn't usable".into()))?;
    request.headers_mut().insert(AUTHORIZATION, bearer);
    request.headers_mut().insert(
        SEC_WEBSOCKET_PROTOCOL,
        HeaderValue::from_static(SUBPROTOCOL),
    );

    let (mut socket, _) =
        tokio_tungstenite::connect_async_tls_with_config(request, None, false, Some(tls()?))
            .await
            .map_err(connect_error)?;
    // The relay's first frame binds the connection; nothing can be sent
    // before it.
    let unbound = || Error::Other("The workspace relay didn't bind the connection".into());
    let max_message_bytes = match tokio::time::timeout(CALL_TIMEOUT, socket.next()).await {
        Ok(Some(Ok(Message::Text(text)))) => binding_limit(&text).ok_or_else(unbound)?,
        Ok(Some(Err(e))) => return Err(Error::Network(e.to_string())),
        _ => return Err(unbound()),
    };

    let (tx, rx) = mpsc::unbounded_channel();
    let (events_tx, events_rx) = mpsc::unbounded_channel();
    tokio::spawn(run(socket, rx, events_tx));
    let aide = Aide {
        tx,
        max_message_bytes,
    };
    Ok((aide, events_rx))
}

fn tls() -> Result<Connector, Error> {
    use rustls_platform_verifier::BuilderVerifierExt;
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let config = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .and_then(|builder| builder.with_platform_verifier())
        .map_err(|e| Error::Other(format!("Couldn't set up TLS: {e}")))?
        .with_no_client_auth();
    Ok(Connector::Rustls(Arc::new(config)))
}

fn connect_error(e: tokio_tungstenite::tungstenite::Error) -> Error {
    use tokio_tungstenite::tungstenite::Error as Ws;
    match e {
        Ws::Http(response) if matches!(response.status().as_u16(), 401 | 403) => Error::SignedOut,
        Ws::Http(response) => Error::Http {
            status: response.status().as_u16(),
            detail: "the workspace relay refused the connection".into(),
        },
        other => Error::Network(other.to_string()),
    }
}

/// The message limit a binding frame sets, or `None` for any other frame.
fn binding_limit(text: &str) -> Option<usize> {
    let frame = serde_json::from_str::<Value>(text).ok()?;
    let binding = frame.get("binding")?;
    let limit = binding.get("max_message_bytes").and_then(Value::as_u64);
    Some(limit.map_or(DEFAULT_MAX_MESSAGE_BYTES, |limit| limit as usize))
}

async fn run(
    mut socket: Socket,
    mut outgoing: mpsc::UnboundedReceiver<Outgoing>,
    events: mpsc::UnboundedSender<Incoming>,
) {
    let mut pending = Pending::new();
    let mut ping = tokio::time::interval(PING_EVERY);
    ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut last_heard = Instant::now();

    let why = loop {
        tokio::select! {
            frame = socket.next() => match frame {
                Some(Ok(Message::Text(text))) => {
                    last_heard = Instant::now();
                    route(&text, &mut pending, &events);
                }
                Some(Ok(Message::Close(frame))) => {
                    break frame.map_or_else(
                        || "the workspace relay closed the connection".to_owned(),
                        |frame| format!("the workspace relay closed the connection ({})", frame.code),
                    );
                }
                Some(Ok(_)) => last_heard = Instant::now(),
                Some(Err(e)) => break e.to_string(),
                None => break "the connection ended".to_owned(),
            },
            out = outgoing.recv() => {
                let frame = match out {
                    // Every handle is gone: nobody wants this connection.
                    None => break "closed".to_owned(),
                    Some(Outgoing::Call { id, frame, reply }) => {
                        pending.insert(id, reply);
                        frame
                    }
                    Some(Outgoing::Reply { id, result }) => match result {
                        Ok(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
                        Err(error) => json!({ "jsonrpc": "2.0", "id": id, "error": error.to_json() }),
                    }
                    .to_string(),
                };
                if let Err(e) = socket.send(Message::Text(Utf8Bytes::from(frame))).await {
                    break e.to_string();
                }
            }
            _ = ping.tick() => {
                if last_heard.elapsed() > DEAD_AFTER {
                    break "the workspace relay stopped answering".to_owned();
                }
                if let Err(e) = socket.send(Message::Ping(Default::default())).await {
                    break e.to_string();
                }
            }
        }
    };

    for (_, reply) in pending.drain() {
        let _ = reply.send(Err(RpcError::local(
            "closed",
            "The connection to the cogent closed",
        )));
    }
    let _ = socket.close(None).await;
    let _ = events.send(Incoming::Closed(why));
}

/// One frame to whoever it's for: the caller waiting on its id, or the owner.
fn route(text: &str, pending: &mut Pending, events: &mpsc::UnboundedSender<Incoming>) {
    let Ok(mut frame) = serde_json::from_str::<Value>(text) else {
        return;
    };
    let method = frame
        .get("method")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let id = frame.get("id").filter(|id| !id.is_null()).cloned();
    let params = frame.get_mut("params").map_or(Value::Null, Value::take);
    match (method, id) {
        (Some(method), Some(id)) => {
            let _ = events.send(Incoming::Request { id, method, params });
        }
        (Some(method), None) => {
            let _ = events.send(Incoming::Notification { method, params });
        }
        (None, Some(id)) => {
            let Some(reply) = id.as_str().and_then(|id| pending.remove(id)) else {
                return;
            };
            let _ = reply.send(match frame.get("error") {
                Some(error) => Err(RpcError::from_json(error)),
                None => Ok(frame.get_mut("result").map_or(Value::Null, Value::take)),
            });
        }
        (None, None) => {}
    }
}

impl Aide {
    /// Makes one request under a fresh id.
    pub async fn call(&self, method: &str, params: Value) -> Result<Value, RpcError> {
        self.call_as(&uuid::Uuid::new_v4().to_string(), method, params)
            .await
    }

    /// Makes one request under `id`. State-changing requests are idempotent
    /// by id: sending the same one again returns the first answer, which is
    /// how an uncertain outcome is recovered.
    ///
    /// A request over the relay's message limit is refused here as
    /// `too_large`: the relay would close the connection on it.
    pub async fn call_as(&self, id: &str, method: &str, params: Value) -> Result<Value, RpcError> {
        let frame =
            json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }).to_string();
        if frame.len() > self.max_message_bytes {
            return Err(RpcError::local(
                "too_large",
                "That is too large to send to the cogent",
            ));
        }
        let (reply, answer) = oneshot::channel();
        let call = Outgoing::Call {
            id: id.to_owned(),
            frame,
            reply,
        };
        let closed = || RpcError::local("closed", "The connection to the cogent closed");
        self.tx.send(call).map_err(|_| closed())?;
        match tokio::time::timeout(CALL_TIMEOUT, answer).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(closed()),
            Err(_) => Err(RpcError::local(
                "timeout",
                "The cogent didn't answer in time",
            )),
        }
    }

    /// Answers a request the workspace made of this frontend.
    pub fn reply(&self, id: Value, result: Result<Value, RpcError>) {
        let _ = self.tx.send(Outgoing::Reply { id, result });
    }

    /// Opens a session, or returns the one `open_id` opened before: the
    /// request id is the session's identity across restarts.
    pub async fn session_open(
        &self,
        open_id: &str,
        scope: &Scope,
        client_id: &str,
        client_kind: &str,
    ) -> Result<Value, RpcError> {
        let params = json!({
            "scope": scope.to_json(),
            "client": { "id": client_id, "kind": client_kind },
        });
        let mut result = self.call_as(open_id, "session.open", params).await?;
        Ok(result.get_mut("session").map_or(Value::Null, Value::take))
    }

    /// Sends one user message. The answer means AIDE took responsibility
    /// for it, not that the cogent has replied.
    ///
    /// Like every request that names a session, a request or a task, it
    /// carries no scope: AIDE knows the scope from what is named.
    pub async fn chat_send(
        &self,
        request_id: &str,
        session_id: &str,
        text: &str,
        context: Value,
    ) -> Result<Value, RpcError> {
        let params = json!({
            "session_id": session_id,
            "messages": [{ "role": "user", "content": text }],
            "context": context,
        });
        self.call_as(request_id, "chat.send", params).await
    }

    /// The session's message records after `after_sequence`, oldest first;
    /// with `None`, the newest page instead, newest first.
    pub async fn chat_history(
        &self,
        session_id: &str,
        after_sequence: Option<u64>,
        limit: u32,
    ) -> Result<Vec<Value>, RpcError> {
        let mut params = json!({ "session_id": session_id, "limit": limit });
        if let Some(after) = after_sequence {
            params["after_sequence"] = json!(after);
        }
        let mut result = self.call("chat.history", params).await?;
        Ok(match result.get_mut("items").map(Value::take) {
            Some(Value::Array(items)) => items,
            _ => Vec::new(),
        })
    }

    /// One request's progress events after the cursor `after`.
    pub async fn chat_events(
        &self,
        session_id: &str,
        request_id: &str,
        after: (u64, u64),
    ) -> Result<Value, RpcError> {
        let params = json!({
            "session_id": session_id,
            "request_id": request_id,
            "after": { "attempt": after.0, "seq": after.1 },
        });
        self.call("chat.events", params).await
    }

    /// Asks AIDE to stop one chat request. There is no session-level stop.
    pub async fn chat_cancel(&self, session_id: &str, request_id: &str) -> Result<Value, RpcError> {
        let params = json!({ "session_id": session_id, "request_id": request_id });
        self.call("chat.cancel", params).await
    }

    /// Lists `sessions`, `tasks` or `goals` in `scope`.
    pub async fn state_list(&self, resource: &str, scope: &Scope) -> Result<Value, RpcError> {
        let params = json!({ "resource": resource, "scope": scope.to_json() });
        self.call("state.list", params).await
    }

    /// Reads one `sessions`, `tasks`, `goals` or `requests` record. The
    /// result holds it as `item`, beside the workspace's `epoch`.
    pub async fn state_get(&self, resource: &str, id: &str) -> Result<Value, RpcError> {
        let params = json!({ "resource": resource, "id": id });
        self.call("state.get", params).await
    }

    pub async fn task_cancel(&self, task_id: &str) -> Result<Value, RpcError> {
        self.call("task.cancel", json!({ "task_id": task_id }))
            .await
    }

    /// Answers a pending approval: `once` or `deny`.
    pub async fn approve(
        &self,
        session_id: &str,
        pending_id: &str,
        allow: bool,
    ) -> Result<Value, RpcError> {
        let choice = if allow { "once" } else { "deny" };
        let response = json!({ "kind": "approval", "choice": choice });
        self.input_respond(session_id, pending_id, response).await
    }

    /// Answers a pending question. The contract deprecates this kind of
    /// pending input for `clarification.request`, and still has a frontend
    /// answer one that a runtime sends.
    pub async fn answer_pending(
        &self,
        session_id: &str,
        pending_id: &str,
        answer: &str,
    ) -> Result<Value, RpcError> {
        let response = json!({ "kind": "clarification", "answer": answer });
        self.input_respond(session_id, pending_id, response).await
    }

    async fn input_respond(
        &self,
        session_id: &str,
        pending_id: &str,
        response: Value,
    ) -> Result<Value, RpcError> {
        let params = json!({
            "session_id": session_id,
            "request_id": pending_id,
            "response": response,
        });
        self.call("input.respond", params).await
    }

    /// Answers a `clarification.request` the frontend accepted earlier.
    /// `scope` is the question's own, as the request gave it.
    pub async fn clarification_response(
        &self,
        question_id: &str,
        answer: &str,
        scope: &Value,
    ) -> Result<Value, RpcError> {
        let params = json!({
            "request_id": question_id,
            "answer": answer,
            "scope": scope,
        });
        self.call("clarification.response", params).await
    }

    /// Reports a change in the frontend's own state. `data` is whatever the
    /// frontend and the cogent agree on.
    pub async fn surface_event(&self, scope: &Scope, data: Value) -> Result<Value, RpcError> {
        let params = json!({ "scope": scope.to_json(), "data": data });
        self.call("surface.event", params).await
    }

    /// Registers the guide to this frontend: what it is, what it does with
    /// the cogent's messages and what it sends. The cogent is given it in
    /// every chat sent from this connection afterwards. It replaces the
    /// `instructions` earlier frontends sent with each `chat.send`, which
    /// AIDE now ignores.
    ///
    /// It holds for this connection while the workspace's backend stays
    /// bound, so register it before the first `chat.send` and again each
    /// time `aide.presence` reports the backend present.
    pub async fn register_client_guide(&self, guide: &str) -> Result<Value, RpcError> {
        let params = json!({ "data": { "kind": "client_guide", "guide": guide } });
        self.call("surface.event", params).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn channels() -> (
        Pending,
        mpsc::UnboundedSender<Incoming>,
        mpsc::UnboundedReceiver<Incoming>,
    ) {
        let (tx, rx) = mpsc::unbounded_channel();
        (HashMap::new(), tx, rx)
    }

    /// A handle with no socket behind it, and what it would have sent.
    fn unconnected(max_message_bytes: usize) -> (Aide, mpsc::UnboundedReceiver<Outgoing>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let aide = Aide {
            tx,
            max_message_bytes,
        };
        (aide, rx)
    }

    /// The method and params of the next request `sent` holds.
    async fn next_request(sent: &mut mpsc::UnboundedReceiver<Outgoing>) -> (String, Value) {
        let Some(Outgoing::Call { frame, .. }) = sent.recv().await else {
            panic!("no request was sent");
        };
        let mut frame: Value = serde_json::from_str(&frame).unwrap();
        let method = frame["method"].as_str().unwrap().to_owned();
        (method, frame["params"].take())
    }

    #[test]
    fn the_binding_frame_sets_the_message_limit() {
        let bound = r#"{"binding":{"frontend_id":"f","version":"1.0.0","max_message_bytes":4096}}"#;
        assert_eq!(binding_limit(bound), Some(4096));
        assert_eq!(
            binding_limit(r#"{"binding":{"frontend_id":"f"}}"#),
            Some(DEFAULT_MAX_MESSAGE_BYTES)
        );
        assert_eq!(
            binding_limit(r#"{"jsonrpc":"2.0","method":"aide.presence"}"#),
            None
        );
        assert_eq!(binding_limit("not json"), None);
    }

    #[tokio::test]
    async fn a_request_over_the_message_limit_is_refused_and_not_sent() {
        let (aide, mut sent) = unconnected(200);
        let error = aide
            .chat_send("r", "s", &"x".repeat(300), json!({}))
            .await
            .unwrap_err();
        assert!(error.is("too_large"));
        assert!(sent.try_recv().is_err());
    }

    #[tokio::test]
    async fn requests_that_name_a_session_carry_no_scope_and_no_instructions() {
        let (aide, mut sent) = unconnected(DEFAULT_MAX_MESSAGE_BYTES);
        let calls = tokio::spawn(async move {
            let _ = tokio::join!(
                aide.chat_send("r", "s", "hi", json!({ "client": "c" })),
                aide.chat_history("s", Some(4), 50),
                aide.chat_cancel("s", "r"),
                aide.approve("s", "p", true),
                aide.state_get("sessions", "s"),
            );
        });
        assert_eq!(
            next_request(&mut sent).await,
            (
                "chat.send".into(),
                json!({
                    "session_id": "s",
                    "messages": [{ "role": "user", "content": "hi" }],
                    "context": { "client": "c" },
                })
            )
        );
        assert_eq!(
            next_request(&mut sent).await,
            (
                "chat.history".into(),
                json!({ "session_id": "s", "limit": 50, "after_sequence": 4 })
            )
        );
        assert_eq!(
            next_request(&mut sent).await,
            (
                "chat.cancel".into(),
                json!({ "session_id": "s", "request_id": "r" })
            )
        );
        assert_eq!(
            next_request(&mut sent).await,
            (
                "input.respond".into(),
                json!({
                    "session_id": "s",
                    "request_id": "p",
                    "response": { "kind": "approval", "choice": "once" },
                })
            )
        );
        assert_eq!(
            next_request(&mut sent).await,
            (
                "state.get".into(),
                json!({ "resource": "sessions", "id": "s" })
            )
        );
        calls.abort();
    }

    #[tokio::test]
    async fn the_client_guide_is_a_surface_event_with_no_scope() {
        let (aide, mut sent) = unconnected(DEFAULT_MAX_MESSAGE_BYTES);
        let call = tokio::spawn(async move { aide.register_client_guide("About me.").await });
        assert_eq!(
            next_request(&mut sent).await,
            (
                "surface.event".into(),
                json!({ "data": { "kind": "client_guide", "guide": "About me." } })
            )
        );
        call.abort();
    }

    #[test]
    fn a_refusal_to_start_model_work_says_why_and_until_when() {
        let refused = json!({
            "code": -32000,
            "message": "Model work cannot start now.",
            "data": {
                "code": "inference_unavailable",
                "reason": "budget_exhausted",
                "until": "2026-12-01T00:00:00Z",
            },
        });
        let error = RpcError::from_json(&refused);
        assert!(error.is("inference_unavailable"));
        assert_eq!(error.reason.as_deref(), Some("budget_exhausted"));
        assert_eq!(error.until.as_deref(), Some("2026-12-01T00:00:00Z"));

        let renewing = json!({
            "code": -32000,
            "message": "Model work cannot start now.",
            "data": { "code": "inference_unavailable", "reason": null, "until": null },
        });
        let error = RpcError::from_json(&renewing);
        assert_eq!((error.reason, error.until), (None, None));
    }

    #[test]
    fn scopes_are_written_as_the_contract_has_them() {
        assert_eq!(
            Scope::Workspace.to_json(),
            json!({ "scope": "workspace", "coworld": null, "league": null })
        );
        let coworld = Scope::Coworld {
            coworld: "cow_1".into(),
            league: "lg_1".into(),
        };
        assert_eq!(
            coworld.to_json(),
            json!({ "scope": "coworld", "coworld": "cow_1", "league": "lg_1" })
        );
    }

    #[test]
    fn an_answer_reaches_the_caller_waiting_on_its_id() {
        let (mut pending, events, mut incoming) = channels();
        let (reply, mut answer) = oneshot::channel();
        pending.insert("a".into(), reply);
        route(
            r#"{"jsonrpc":"2.0","id":"a","result":{"ok":1}}"#,
            &mut pending,
            &events,
        );
        assert_eq!(answer.try_recv().unwrap().unwrap(), json!({ "ok": 1 }));
        assert!(pending.is_empty());
        assert!(incoming.try_recv().is_err());
    }

    #[test]
    fn a_refusal_carries_its_kind_and_retry_delay() {
        let (mut pending, events, _incoming) = channels();
        let (reply, mut answer) = oneshot::channel();
        pending.insert("a".into(), reply);
        let frame = r#"{"jsonrpc":"2.0","id":"a","error":{"code":-32000,"message":"Workspace application backend is reconnecting","data":{"retry_after_ms":1000,"code":"starting","outcome":"not_delivered"}}}"#;
        route(frame, &mut pending, &events);
        let error = answer.try_recv().unwrap().unwrap_err();
        assert!(error.is("starting"));
        assert_eq!(error.retry_after_ms, Some(1000));
    }

    #[test]
    fn notifications_and_requests_go_to_the_owner() {
        let (mut pending, events, mut incoming) = channels();
        route(
            r#"{"jsonrpc":"2.0","method":"aide.presence","params":{"present":true}}"#,
            &mut pending,
            &events,
        );
        route(
            r#"{"jsonrpc":"2.0","id":"q","method":"clarification.request","params":{"prompt":"?"}}"#,
            &mut pending,
            &events,
        );
        route("not json", &mut pending, &events);
        assert!(matches!(
            incoming.try_recv().unwrap(),
            Incoming::Notification { method, .. } if method == "aide.presence"
        ));
        assert!(matches!(
            incoming.try_recv().unwrap(),
            Incoming::Request { method, id, .. } if method == "clarification.request" && id == json!("q")
        ));
        assert!(incoming.try_recv().is_err());
    }

    #[test]
    fn a_refusal_of_the_workspaces_request_names_its_kind() {
        assert_eq!(
            RpcError::unsupported("browser.act").to_json(),
            json!({
                "code": -32000,
                "message": "This client doesn't support browser.act.",
                "data": { "code": "unsupported" },
            })
        );
    }
}
