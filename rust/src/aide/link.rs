//! The connection: one task that owns the socket, opens another after every
//! loss, and does everything the protocol asks of an app on it.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::panic::AssertUnwindSafe;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{FutureExt, SinkExt, StreamExt};
use serde_json::{Map, Value, json};
use tokio::sync::{mpsc, oneshot, watch};
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::http::header::SEC_WEBSOCKET_PROTOCOL;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::{Message as Frame, Utf8Bytes};
use tokio_tungstenite::{Connector, MaybeTlsStream, WebSocketStream};

use super::chat::{Thread, backoff, retryable, starting_delay};
use super::{
    AideEpisode, AideError, Connection, Options, Registry, Reports, Shared, Socket, Workspace,
};

const SUBPROTOCOL: &str = "aide.2";
/// This side's own time limit on a request it made, and on a connection
/// getting bound. The outcome is unknown after it.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// A `hello` is sent again this many times when no answer comes.
const HELLO_ATTEMPTS: u32 = 6;
/// A starting workspace is sent `hello` again at most this many times, and
/// for at most this long in all. The cogent being announced starts both
/// over.
const STARTING_ATTEMPTS: u32 = 60;
const STARTING_DEADLINE: Duration = Duration::from_secs(600);
/// How many answered `act` ids a connection remembers, so that a repeated
/// id is never run twice.
const REMEMBERED_ACTS: usize = 256;
/// The pauses between connections: doubling from the first to the last.
const RECONNECT_FIRST: Duration = Duration::from_secs(1);
const RECONNECT_LAST: Duration = Duration::from_secs(30);
/// A socket can die without a close ever arriving. Pinging finds that out.
const PING_EVERY: Duration = Duration::from_secs(20);
const DEAD_AFTER: Duration = Duration::from_secs(60);
/// The methods this side receives that are notifications.
const NOTIFICATIONS: [&str; 3] = ["chat.message", "chat.state", "aide.presence"];

/// How long a closing socket waits for the relay to close it too.
const CLOSE_WAIT: Duration = Duration::from_secs(1);
/// The kinds a closure may refuse with. Anything else is `failed`.
const REFUSAL_KINDS: [&str; 6] = [
    "not_found",
    "invalid",
    "failed",
    "forbidden",
    "busy",
    "too_large",
];

type Stream = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

/// What the handles ask of the connection's task.
pub(crate) enum Cmd {
    /// A sensor or an actuator was added or removed.
    Registered,
    /// A state sensor's reading may have changed.
    Changed {
        sensor: String,
        id: u64,
    },
    /// An event of an events sensor, as JSON text.
    Emit {
        sensor: String,
        id: u64,
        event: String,
    },
    /// A request to the cogent, on the socket `epoch` names or the one
    /// bound now.
    Request {
        epoch: Option<u64>,
        id: String,
        method: &'static str,
        params: Value,
        reply: oneshot::Sender<Result<Value, AideError>>,
    },
    /// An actuator ran, or a sensor was read for a pull.
    Answered {
        epoch: u64,
        id: Value,
        act: bool,
        outcome: Result<Value, AideError>,
    },
    Reconnect,
    Close,
}

/// What a request in flight needs to know of the connection.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Link {
    /// Counts the bound sockets; `None` while none is bound.
    pub epoch: Option<u64>,
    /// Counts the times the relay announced the cogent after its first
    /// word on presence.
    pub turn: u64,
    /// The client has ended.
    pub closed: bool,
}

pub(crate) fn tls() -> Result<Connector, AideError> {
    use rustls_platform_verifier::BuilderVerifierExt;
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let config = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .and_then(|builder| builder.with_platform_verifier())
        .map_err(|e| AideError::new("failed", format!("Couldn't set up TLS: {e}")))?
        .with_no_client_auth();
    Ok(Connector::Rustls(Arc::new(config)))
}

/// How a try at a bound socket went.
enum Opened {
    Bound(Box<Stream>, usize),
    /// The relay closed the socket with 1008: it does not take the
    /// credential.
    Unauthorized,
    Failed,
}

/// Opens a socket, sends the credential as its first frame, and waits for
/// the relay's binding.
async fn open(url: String, tls: Connector, token: String) -> Opened {
    let bind = async {
        let Ok(mut request) = url.into_client_request() else {
            return Opened::Failed;
        };
        let protocol = HeaderValue::from_static(SUBPROTOCOL);
        request
            .headers_mut()
            .insert(SEC_WEBSOCKET_PROTOCOL, protocol);
        let connecting =
            tokio_tungstenite::connect_async_tls_with_config(request, None, false, Some(tls));
        let Ok((mut socket, _)) = connecting.await else {
            return Opened::Failed;
        };
        // The one way to say who this is. Nothing follows it until the
        // relay binds.
        let auth = json!({ "auth": { "token": token } }).to_string();
        if socket
            .send(Frame::Text(Utf8Bytes::from(auth)))
            .await
            .is_err()
        {
            return Opened::Failed;
        }
        loop {
            match socket.next().await {
                Some(Ok(Frame::Text(text))) => {
                    return match binding_limit(&text) {
                        Some(limit) => Opened::Bound(Box::new(socket), limit),
                        None => {
                            let _ = socket.close(None).await;
                            Opened::Failed
                        }
                    };
                }
                Some(Ok(Frame::Close(Some(frame)))) if frame.code == CloseCode::Policy => {
                    // Sends the answer to the relay's close, so that the
                    // socket ends as the relay closed it.
                    let _ = socket.flush().await;
                    return Opened::Unauthorized;
                }
                Some(Ok(Frame::Ping(_) | Frame::Pong(_))) => {}
                _ => return Opened::Failed,
            }
        }
    };
    tokio::time::timeout(REQUEST_TIMEOUT, bind)
        .await
        .unwrap_or(Opened::Failed)
}

/// The frame limit a binding sets, or `None` for any other frame.
fn binding_limit(text: &str) -> Option<usize> {
    let frame = serde_json::from_str::<Value>(text).ok()?;
    let limit = frame.get("binding")?.get("max_message_bytes")?.as_u64()?;
    usize::try_from(limit).ok()
}

fn refusal_text(id: &Value, error: &AideError) -> String {
    let mut data = error.data.clone();
    data.insert("code".into(), error.kind.as_str().into());
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32000, "message": error.message, "data": data } })
        .to_string()
}

fn refusal(id: &Value, kind: &str, message: String) -> String {
    refusal_text(id, &AideError::new(kind, message))
}

/// The client, between and across connections.
pub(crate) struct Client {
    pub url: String,
    pub tls: Connector,
    pub credential: Box<dyn Fn() -> Option<String> + Send + Sync>,
    pub options: Options,
    pub registry: Arc<Mutex<Registry>>,
    pub inbox: mpsc::UnboundedReceiver<Cmd>,
    /// For what a closure's task sends back.
    pub cmds: mpsc::UnboundedSender<Cmd>,
    pub shared: Arc<Shared>,
    pub link: watch::Sender<Link>,
}

/// What a command means while no socket is bound.
enum Idle {
    Go,
    Reconnect,
    Close,
}

impl Client {
    fn set_connection(&self, change: impl FnOnce(&mut Connection)) {
        self.shared.connection.send_if_modified(|connection| {
            let before = connection.clone();
            change(connection);
            *connection != before
        });
    }

    fn idle(&self, cmd: Option<Cmd>) -> Idle {
        match cmd {
            None | Some(Cmd::Close) => Idle::Close,
            Some(Cmd::Reconnect) => Idle::Reconnect,
            Some(Cmd::Request { reply, .. }) => {
                let _ = reply.send(Err(AideError::lost(
                    "There is no connection to your workspace now.",
                )));
                Idle::Go
            }
            Some(_) => Idle::Go,
        }
    }

    /// One socket at a time, opened again with a growing pause after every
    /// close, until the client is closed.
    pub async fn run(mut self) {
        let mut thread = Thread::new(Arc::clone(&self.shared), self.options.history);
        let mut pause = RECONNECT_FIRST;
        let mut epoch = 0;
        let fatal = 'connections: loop {
            let Some(token) = (self.credential)().filter(|token| !token.is_empty()) else {
                break Some(AideError::new(
                    "unauthorized",
                    "There is no credential to connect with.",
                ));
            };
            let opening = open(self.url.clone(), self.tls.clone(), token);
            tokio::pin!(opening);
            let opened = loop {
                tokio::select! {
                    opened = &mut opening => break opened,
                    cmd = self.inbox.recv() => if let Idle::Close = self.idle(cmd) {
                        break 'connections None;
                    },
                }
            };
            let mut refused = None;
            match opened {
                Opened::Bound(socket, max_message_bytes) => {
                    pause = RECONNECT_FIRST;
                    epoch += 1;
                    let bound = Bound::new(&mut self, &mut thread, epoch, max_message_bytes);
                    if bound.run(*socket).await {
                        break None;
                    }
                }
                Opened::Unauthorized => {
                    let message = "The relay refused the credential.";
                    refused = Some(AideError::new("unauthorized", message));
                }
                Opened::Failed => {}
            }
            self.set_connection(|connection| {
                *connection = Connection {
                    socket: Socket::Connecting,
                    present: false,
                    ready: false,
                    workspace: connection.workspace,
                    error: refused,
                    episode: None,
                };
            });
            let waited = tokio::time::sleep(pause);
            tokio::pin!(waited);
            loop {
                tokio::select! {
                    () = &mut waited => break,
                    cmd = self.inbox.recv() => match self.idle(cmd) {
                        Idle::Close => break 'connections None,
                        Idle::Reconnect => break,
                        Idle::Go => {}
                    },
                }
            }
            pause = (pause * 2).min(RECONNECT_LAST);
        };
        self.link.send_modify(|link| {
            link.epoch = None;
            link.closed = true;
        });
        self.set_connection(|connection| {
            *connection = Connection {
                socket: Socket::Closed,
                present: false,
                ready: false,
                workspace: None,
                error: fatal,
                episode: None,
            };
        });
        // Whatever still asks is told there is nothing to ask.
        self.inbox.close();
        while let Some(cmd) = self.inbox.recv().await {
            self.idle(Some(cmd));
        }
    }
}

/// Who waits for the answer to a request this client made.
enum Waiter {
    /// The `hello` of this run.
    Hello(u64),
    History,
    Callers(Vec<oneshot::Sender<Result<Value, AideError>>>),
}

enum Timer {
    /// A subscription may push again.
    Push { sensor: String, serial: u64 },
    /// The `hello` of this run is sent again.
    Hello(u64),
    /// No answer came to this request.
    Unanswered { id: String, serial: u64 },
}

/// The newest `hello` of a connection.
struct Hello {
    id: String,
    /// The registration it carried, as JSON text.
    text: String,
    answered: bool,
}

/// One sensor's subscription on one connection.
struct Subscription {
    /// Which registration of the sensor's name it is for.
    sensor_id: u64,
    serial: u64,
    interval: Duration,
    /// The `seq` of the last push; the first is 1.
    seq: u64,
    pushed_at: Option<Instant>,
    scheduled: bool,
    /// State: the JSON text last pushed, when the reading was last taken,
    /// and whether it may have changed since.
    last: Option<String>,
    read_at: Option<Instant>,
    due: bool,
    /// Events: the JSON text of each one not pushed yet, and how many
    /// older ones were let go.
    events: VecDeque<String>,
    dropped: u64,
}

/// One bound socket, from its binding to its close.
struct Bound<'a> {
    client: &'a mut Client,
    thread: &'a mut Thread,
    epoch: u64,
    max_message_bytes: usize,
    /// Frames to send, in order.
    out: VecDeque<String>,
    /// What the relay last said of the cogent; `None` until it has said.
    present: Option<bool>,
    timers: BTreeMap<(Instant, u64), Timer>,
    /// Numbers timers, subscriptions and requests, so that a stale timer
    /// is told from a live one.
    serial: u64,
    waiting: HashMap<String, (u64, Waiter)>,
    hello: Option<Hello>,
    hello_run: u64,
    hello_attempt: u32,
    hello_starting: u32,
    hello_since: Instant,
    /// A registration change waits for the commands behind it.
    hello_queued: bool,
    /// The id of the history request in flight, and whether to read again
    /// after it.
    reading: Option<String>,
    read_again: bool,
    subscriptions: HashMap<String, Subscription>,
    /// The answer to each `act` id of this connection, or `None` while it
    /// runs, and the order they came in.
    acts: HashMap<String, Option<String>>,
    act_order: VecDeque<String>,
}

impl<'a> Bound<'a> {
    fn new(
        client: &'a mut Client,
        thread: &'a mut Thread,
        epoch: u64,
        max_message_bytes: usize,
    ) -> Self {
        Self {
            client,
            thread,
            epoch,
            max_message_bytes,
            out: VecDeque::new(),
            present: None,
            timers: BTreeMap::new(),
            serial: 0,
            waiting: HashMap::new(),
            hello: None,
            hello_run: 0,
            hello_attempt: 0,
            hello_starting: 0,
            hello_since: Instant::now(),
            hello_queued: false,
            reading: None,
            read_again: false,
            subscriptions: HashMap::new(),
            acts: HashMap::new(),
            act_order: VecDeque::new(),
        }
    }

    /// Runs the connection until it ends. Returns whether the client was
    /// closed, as opposed to the socket lost.
    async fn run(mut self, mut socket: Stream) -> bool {
        self.client.set_connection(|connection| {
            *connection = Connection {
                socket: Socket::Bound,
                present: false,
                ready: false,
                workspace: None,
                error: None,
                episode: None,
            };
        });
        // `hello` is the first frame after the binding; whatever waited
        // for a socket follows it.
        self.greet();
        let epoch = self.epoch;
        self.client
            .link
            .send_modify(|link| link.epoch = Some(epoch));

        let mut ping = tokio::time::interval_at(Instant::now() + PING_EVERY, PING_EVERY);
        ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut last_heard = Instant::now();
        let closed = 'frames: loop {
            while let Some(text) = self.out.pop_front() {
                if socket
                    .feed(Frame::Text(Utf8Bytes::from(text)))
                    .await
                    .is_err()
                {
                    break 'frames false;
                }
            }
            if socket.flush().await.is_err() {
                break false;
            }
            let next_timer = self.timers.keys().next().map(|(at, _)| *at);
            let timer = async {
                match next_timer {
                    Some(at) => tokio::time::sleep_until(at).await,
                    None => std::future::pending().await,
                }
            };
            tokio::select! {
                // Commands first, so that what the app changes or emits in
                // one go makes one push, and several registrations one
                // `hello`.
                biased;
                cmd = self.client.inbox.recv() => {
                    let mut cmd = cmd;
                    loop {
                        match cmd {
                            None | Some(Cmd::Close) => break 'frames true,
                            Some(Cmd::Reconnect) => {}
                            Some(cmd) => self.command(cmd),
                        }
                        cmd = match self.client.inbox.try_recv() {
                            Ok(cmd) => Some(cmd),
                            Err(_) => break,
                        };
                    }
                    if std::mem::take(&mut self.hello_queued) {
                        self.registration_changed();
                    }
                }
                frame = socket.next() => match frame {
                    Some(Ok(Frame::Text(text))) => {
                        last_heard = Instant::now();
                        self.frame(&text);
                    }
                    Some(Ok(Frame::Close(_))) | Some(Err(_)) | None => break false,
                    Some(Ok(_)) => last_heard = Instant::now(),
                },
                () = timer => self.fire(),
                _ = ping.tick() => {
                    if last_heard.elapsed() > DEAD_AFTER
                        || socket.send(Frame::Ping(Default::default())).await.is_err()
                    {
                        break false;
                    }
                }
            }
        };

        let normal = CloseFrame {
            code: CloseCode::Normal,
            reason: Utf8Bytes::from_static(""),
        };
        // Closes it, or sends the answer to the relay's own close, and gives
        // the relay a moment to end the socket from its side.
        let _ = socket.close(Some(normal)).await;
        let _ = socket.flush().await;
        let ended = async { while let Some(Ok(_)) = socket.next().await {} };
        let _ = tokio::time::timeout(CLOSE_WAIT, ended).await;
        self.client.link.send_modify(|link| link.epoch = None);
        for (_, (_, waiter)) in self.waiting.drain() {
            if let Waiter::Callers(callers) = waiter {
                for caller in callers {
                    let _ = caller.send(Err(AideError::lost(
                        "The connection to your workspace was lost. Your request has not been discarded.",
                    )));
                }
            }
        }
        closed
    }

    fn fits(&self, text: &str) -> bool {
        text.len() <= self.max_message_bytes
    }

    fn after(&mut self, wait: Duration, timer: Timer) {
        self.serial += 1;
        self.timers
            .insert((Instant::now() + wait, self.serial), timer);
    }

    fn fire(&mut self) {
        let now = Instant::now();
        while let Some(entry) = self.timers.first_entry() {
            if entry.key().0 > now {
                break;
            }
            match entry.remove() {
                Timer::Push { sensor, serial } => {
                    let live = self.subscriptions.get_mut(&sensor);
                    if let Some(held) = live.filter(|held| held.serial == serial) {
                        held.scheduled = false;
                        self.push(&sensor);
                    }
                }
                Timer::Hello(run) if run == self.hello_run => self.send_hello(),
                Timer::Hello(_) => {}
                Timer::Unanswered { id, serial } => {
                    if self
                        .waiting
                        .get(&id)
                        .is_some_and(|(held, _)| *held == serial)
                    {
                        let late = AideError::lost("Your workspace did not answer in time.");
                        self.settle(&id, Err(late));
                    }
                }
            }
        }
    }

    fn command(&mut self, cmd: Cmd) {
        match cmd {
            Cmd::Registered => self.hello_queued = true,
            Cmd::Changed { sensor, id } => {
                let held = self.subscriptions.get_mut(&sensor);
                if let Some(held) = held.filter(|held| held.sensor_id == id) {
                    held.due = true;
                    self.schedule(&sensor);
                }
            }
            Cmd::Emit { sensor, id, event } => {
                let buffer = {
                    let registry = self.client.registry.lock().unwrap();
                    match registry
                        .sensor(&sensor)
                        .map(|(_, sensor)| &sensor.subscribe)
                    {
                        Some(Some(part)) => match part.reports {
                            Reports::Events { buffer } => buffer,
                            Reports::State(_) => return,
                        },
                        _ => return,
                    }
                };
                let held = self.subscriptions.get_mut(&sensor);
                if let Some(held) = held.filter(|held| held.sensor_id == id) {
                    held.events.push_back(event);
                    if held.events.len() > buffer {
                        held.events.pop_front();
                        held.dropped += 1;
                    }
                    self.schedule(&sensor);
                }
            }
            Cmd::Request {
                epoch,
                id,
                method,
                params,
                reply,
            } => {
                if epoch.is_some_and(|epoch| epoch != self.epoch) {
                    let _ = reply.send(Err(AideError::lost(
                        "The connection to your workspace was lost.",
                    )));
                    return;
                }
                // The same id again, while the first waits, is sent again
                // and shares its answer.
                let mut callers = match self.waiting.remove(&id) {
                    Some((_, Waiter::Callers(callers))) => callers,
                    _ => Vec::new(),
                };
                match self.ask(&id, method, &params) {
                    Ok(()) => {
                        callers.push(reply);
                        self.wait_for(id, Waiter::Callers(callers));
                    }
                    Err(error) => {
                        let _ = reply.send(Err(error));
                    }
                }
            }
            Cmd::Answered {
                epoch,
                id,
                act,
                outcome,
            } => {
                if epoch == self.epoch {
                    self.answer(&id, act, outcome);
                }
            }
            Cmd::Reconnect | Cmd::Close => {}
        }
    }

    /// Queues a request, unless it is too large for the relay to carry.
    fn ask(&mut self, id: &str, method: &str, params: &Value) -> Result<(), AideError> {
        let text =
            json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }).to_string();
        if !self.fits(&text) {
            let message = "Message too large. Shorten it and send again.";
            return Err(AideError::new("too_large", message));
        }
        self.out.push_back(text);
        Ok(())
    }

    fn wait_for(&mut self, id: String, waiter: Waiter) {
        self.serial += 1;
        let serial = self.serial;
        self.waiting.insert(id.clone(), (serial, waiter));
        self.after(REQUEST_TIMEOUT, Timer::Unanswered { id, serial });
    }

    /// One frame from the relay.
    fn frame(&mut self, text: &str) {
        let Ok(Value::Object(mut frame)) = serde_json::from_str::<Value>(text) else {
            return;
        };
        if frame.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
            return;
        }
        let id = frame.get("id").cloned();
        let method = frame.get("method").and_then(Value::as_str);
        let method = method.map(str::to_owned);
        let params = match frame.remove("params") {
            Some(Value::Object(params)) => params,
            _ => Map::new(),
        };
        match (method, id) {
            // Every frame has an id, so the method alone says which are
            // notifications; every other method is a request.
            (Some(method), _) if NOTIFICATIONS.contains(&method.as_str()) => {
                self.notified(&method, &Value::Object(params));
            }
            (Some(method), Some(id)) if id.is_string() || id.is_number() => {
                self.requested(id, &method, params);
            }
            (None, Some(Value::String(id))) => {
                let reply = match frame.get("error") {
                    Some(error) => Err(AideError::from_answer(error)),
                    None => Ok(frame.remove("result").unwrap_or(Value::Null)),
                };
                self.settle(&id, reply);
            }
            _ => {}
        }
    }

    /// The answer to a request this client made, or the lack of one.
    fn settle(&mut self, id: &str, reply: Result<Value, AideError>) {
        let Some((_, waiter)) = self.waiting.remove(id) else {
            return;
        };
        if matches!(waiter, Waiter::Hello(run) if run != self.hello_run) {
            return;
        }
        if let Err(error) = &reply {
            let workspace = match error.kind.as_str() {
                "starting" => Some(Workspace::Starting),
                "paused" => Some(Workspace::Paused),
                "gone" => Some(Workspace::Gone),
                _ => None,
            };
            if workspace.is_some() {
                self.client.set_connection(|connection| {
                    connection.ready = false;
                    connection.workspace = workspace;
                    connection.episode = None;
                });
            }
        }
        match waiter {
            Waiter::Hello(run) => self.hello_answered(run, reply),
            Waiter::History => self.history_answered(id, reply),
            Waiter::Callers(callers) => {
                for caller in callers {
                    let _ = caller.send(reply.clone());
                }
            }
        }
    }

    fn notified(&mut self, method: &str, params: &Value) {
        if method == "chat.message" || method == "chat.state" {
            if self.thread.notified(method, params) {
                self.catch_up();
            }
            return;
        }
        let present = params.get("present").and_then(Value::as_bool);
        let (true, Some(present)) = (method == "aide.presence", present) else {
            return;
        };
        let first = self.present.replace(present).is_none();
        // Every word on presence ends every subscription: the cogent left,
        // or the one there now is a new connection.
        self.subscriptions.clear();
        if !present {
            if !first {
                self.hello_run += 1;
                self.hello = None;
            }
            self.client.set_connection(|connection| {
                connection.present = false;
                connection.ready = false;
                connection.episode = None;
            });
            return;
        }
        // The relay's first word on presence needs no `hello`: the one sent
        // at the binding is already on its way. Every later `true` is a
        // cogent connection that has not heard from this app, whether or
        // not a `false` came before it.
        if first {
            self.client.set_connection(|connection| {
                connection.present = true;
                connection.workspace = None;
            });
            return;
        }
        self.client.set_connection(|connection| {
            connection.present = true;
            connection.ready = false;
            connection.workspace = None;
            connection.episode = None;
        });
        self.greet();
        // After the `hello`, so that a request that waited for the
        // cogent follows it.
        self.client.link.send_modify(|link| link.turn += 1);
    }

    /// A sensor or an actuator was added or removed.
    fn registration_changed(&mut self) {
        // A removed sensor's subscription ends with it.
        {
            let registry = self.client.registry.lock().unwrap();
            self.subscriptions.retain(|name, held| {
                let sensor = registry.sensor(name);
                sensor.is_some_and(|(id, _)| *id == held.sensor_id)
            });
        }
        // With the cogent away there is nobody to tell, and a request
        // would wake the workspace: the `hello` sent when the cogent is
        // announced carries the registration as it is then. The
        // subscriptions of the sensors still registered are kept.
        if self.present != Some(false) {
            self.greet();
        }
    }

    fn registration(&self) -> Value {
        let Options {
            app,
            coworld,
            guide,
            ..
        } = &self.client.options;
        let mut hello = json!({ "app": { "id": app.id } });
        for (key, value) in [
            ("name", &app.name),
            ("version", &app.version),
            ("kind", &app.kind),
        ] {
            if let Some(value) = value {
                hello["app"][key] = json!(value);
            }
        }
        if let Some(coworld) = coworld {
            hello["coworld"] = json!({ "id": coworld.id });
            if let Some(league) = &coworld.league {
                hello["coworld"]["league"] = json!(league);
            }
        }
        if let Some(guide) = guide {
            hello["guide"] = json!(guide);
        }
        let (sensors, actuators) = self.client.registry.lock().unwrap().listed();
        hello["sensors"] = Value::Array(sensors);
        hello["actuators"] = Value::Array(actuators);
        hello
    }

    /// Sends `hello`, and again while the workspace is starting or no
    /// answer comes. A later `hello` replaces it.
    fn greet(&mut self) {
        let text = self.registration().to_string();
        // An unanswered `hello` that says the same is the same request: it
        // keeps its id.
        let same = self.hello.take().filter(|h| !h.answered && h.text == text);
        let id = same.map_or_else(|| uuid::Uuid::new_v4().to_string(), |hello| hello.id);
        self.hello = Some(Hello {
            id,
            text,
            answered: false,
        });
        self.hello_run += 1;
        self.hello_attempt = 0;
        self.hello_starting = 0;
        self.hello_since = Instant::now();
        self.send_hello();
    }

    fn send_hello(&mut self) {
        let Some(hello) = &self.hello else {
            return;
        };
        let id = hello.id.clone();
        let text = format!(
            r#"{{"jsonrpc":"2.0","id":{},"method":"hello","params":{}}}"#,
            Value::from(id.as_str()),
            hello.text
        );
        if !self.fits(&text) {
            let message = "The registration does not fit in one frame.";
            let error = Some(AideError::new("too_large", message));
            self.client.set_connection(|connection| {
                connection.ready = false;
                connection.error = error;
                connection.episode = None;
            });
            return;
        }
        self.out.push_back(text);
        self.wait_for(id, Waiter::Hello(self.hello_run));
    }

    fn hello_answered(&mut self, run: u64, reply: Result<Value, AideError>) {
        if run != self.hello_run {
            return;
        }
        let error = match reply {
            Ok(result) => {
                if let Some(hello) = &mut self.hello {
                    hello.answered = true;
                }
                if self.present == Some(false) {
                    return;
                }
                let episode = result.get("episode").and_then(AideEpisode::from_value);
                self.client.set_connection(|connection| {
                    connection.ready = true;
                    connection.workspace = None;
                    connection.error = None;
                    connection.episode = episode;
                });
                self.thread
                    .greeted(result.get("chat").unwrap_or(&Value::Null));
                self.catch_up();
                return;
            }
            Err(error) => error,
        };
        // The cogent being announced sends its own `hello`, which replaces
        // this one. `settle` has already said that the workspace is starting,
        // paused or gone.
        if error.is("starting") {
            self.hello_starting += 1;
            if self.hello_starting < STARTING_ATTEMPTS
                && self.hello_since.elapsed() < STARTING_DEADLINE
            {
                self.after(starting_delay(&error), Timer::Hello(run));
            }
        } else if retryable(&error) {
            self.hello_attempt += 1;
            if self.hello_attempt < HELLO_ATTEMPTS {
                self.client.set_connection(|connection| {
                    connection.ready = false;
                    connection.episode = None;
                });
                self.after(backoff(self.hello_attempt), Timer::Hello(run));
            } else {
                self.client.set_connection(|connection| {
                    connection.ready = false;
                    connection.error = Some(error);
                    connection.episode = None;
                });
            }
        } else if !error.is("paused") && !error.is("gone") {
            self.client.set_connection(|connection| {
                connection.ready = false;
                connection.error = Some(error);
                connection.episode = None;
            });
        }
    }

    /// Reads the history after the last message held, page by page.
    fn catch_up(&mut self) {
        if self.reading.is_some() {
            self.read_again = true;
            return;
        }
        self.read_again = false;
        let id = uuid::Uuid::new_v4().to_string();
        let params = json!({ "after_seq": self.thread.last_seq() });
        if self.ask(&id, "chat.history", &params).is_ok() {
            self.reading = Some(id.clone());
            self.wait_for(id, Waiter::History);
        }
    }

    fn history_answered(&mut self, id: &str, reply: Result<Value, AideError>) {
        if self.reading.as_deref() != Some(id) {
            return;
        }
        self.reading = None;
        // After a failure the next `hello`, or the next skipped `seq`,
        // reads it again.
        let Ok(page) = reply else {
            return;
        };
        if self.thread.page(&page) || self.read_again {
            self.catch_up();
        } else {
            // The history is the record: what it did not list between here
            // and a pushed message does not exist.
            self.thread.drain(true);
        }
    }

    /// A request from the cogent.
    fn requested(&mut self, id: Value, method: &str, params: Map<String, Value>) {
        let named = |key: &str| params.get(key).and_then(Value::as_str).map(str::to_owned);
        match method {
            "act" => self.act(id, named("actuator"), params),
            "pull" => self.pull(id, named("sensor"), params),
            "subscribe" => self.subscribe(&id, named("sensor"), params.get("interval_ms")),
            "unsubscribe" => {
                if let Some(sensor) = named("sensor") {
                    self.subscriptions.remove(&sensor);
                }
                let text = json!({ "jsonrpc": "2.0", "id": id, "result": {} }).to_string();
                self.out.push_back(text);
            }
            _ => {
                let message = format!("This app does not know the method {method}.");
                self.out.push_back(refusal(&id, "unsupported", message));
            }
        }
    }

    /// Runs a closure of the app's on a task of its own, and brings what it
    /// returned back as a command. A closure that panics has failed.
    fn spawn(&self, id: Value, act: bool, work: super::Boxed<Result<Value, AideError>>) {
        let cmds = self.client.cmds.clone();
        let epoch = self.epoch;
        tokio::spawn(async move {
            let outcome = AssertUnwindSafe(work).catch_unwind().await;
            let outcome = outcome
                .unwrap_or_else(|_| Err(AideError::new("failed", "The app's code panicked.")));
            let _ = cmds.send(Cmd::Answered {
                epoch,
                id,
                act,
                outcome,
            });
        });
    }

    fn act(&mut self, id: Value, actuator: Option<String>, mut params: Map<String, Value>) {
        // A repeated id is the same request: it gets the first answer
        // again, and the actuator is not run again.
        let key = id.to_string();
        if let Some(before) = self.acts.get(&key) {
            self.out.extend(before.clone());
            return;
        }
        self.acts.insert(key.clone(), None);
        self.act_order.push_back(key);
        let run = actuator.as_deref().and_then(|name| {
            let registry = self.client.registry.lock().unwrap();
            registry.run_of(name)
        });
        match run {
            Some(run) => {
                let args = params.remove("args").unwrap_or(Value::Null);
                self.spawn(id, true, run(args));
            }
            None => {
                let named = actuator.unwrap_or_default();
                let message = format!("This app has no actuator named {named}.");
                self.answer(&id, true, Err(AideError::new("not_found", message)));
            }
        }
    }

    fn pull(&mut self, id: Value, sensor: Option<String>, mut params: Map<String, Value>) {
        let read = sensor.as_deref().and_then(|name| {
            let registry = self.client.registry.lock().unwrap();
            registry.sensor(name)?.1.pull.clone()
        });
        match read {
            Some(read) => {
                let args = params.remove("args").unwrap_or(Value::Null);
                self.spawn(id, false, read(args));
            }
            None => {
                let named = sensor.unwrap_or_default();
                let message = format!("This app has no sensor named {named} to pull.");
                self.answer(&id, false, Err(AideError::new("not_found", message)));
            }
        }
    }

    /// Answers an `act` or a `pull` with what the app's closure returned.
    fn answer(&mut self, id: &Value, act: bool, outcome: Result<Value, AideError>) {
        let text = match outcome {
            Ok(value) => {
                let result = match (act, value) {
                    (true, Value::Null) => json!({}),
                    (true, value) => json!({ "result": value }),
                    (false, value) => json!({ "value": value }),
                };
                let text = json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string();
                if self.fits(&text) {
                    text
                } else {
                    let message = "The answer does not fit in one frame.";
                    refusal(id, "too_large", message.into())
                }
            }
            Err(mut error) => {
                if !REFUSAL_KINDS.contains(&error.kind.as_str()) {
                    error.kind = "failed".into();
                }
                refusal_text(id, &error)
            }
        };
        if act {
            self.acts.insert(id.to_string(), Some(text.clone()));
            while self.act_order.len() > REMEMBERED_ACTS {
                // The oldest is forgotten, unless it is still running.
                let oldest = &self.act_order[0];
                if self.acts.get(oldest).is_some_and(Option::is_none) {
                    break;
                }
                self.acts.remove(oldest);
                self.act_order.pop_front();
            }
        }
        self.out.push_back(text);
    }

    /// Answers a `subscribe`, and starts the subscription when it can.
    fn subscribe(&mut self, id: &Value, sensor: Option<String>, asked: Option<&Value>) {
        let part = sensor.as_deref().and_then(|name| {
            let registry = self.client.registry.lock().unwrap();
            let (sensor_id, sensor) = registry.sensor(name)?;
            Some((*sensor_id, sensor.subscribe.as_ref()?.min_interval_ms))
        });
        let (Some(name), Some((sensor_id, min_interval_ms))) = (sensor.clone(), part) else {
            let named = sensor.unwrap_or_default();
            let message = format!("This app has no sensor named {named} to subscribe to.");
            self.out.push_back(refusal(id, "not_found", message));
            return;
        };
        // The larger of what was asked and the sensor's minimum, said back
        // as it was given.
        let minimum = (
            Duration::from_millis(min_interval_ms),
            json!(min_interval_ms),
        );
        let kept = match asked {
            None | Some(Value::Null) => Some(minimum),
            Some(asked) => asked
                .as_f64()
                .filter(|ms| *ms >= 0.0)
                .and_then(|ms| Duration::try_from_secs_f64(ms / 1000.0).ok())
                .map(|interval| match interval > minimum.0 {
                    true => (interval, asked.clone()),
                    false => minimum,
                }),
        };
        let Some((interval, kept)) = kept else {
            let message = "interval_ms must be a number of milliseconds, zero or more.";
            self.out.push_back(refusal(id, "invalid", message.into()));
            return;
        };
        // A second subscribe replaces the first. Events not pushed yet are
        // still owed.
        let before = self.subscriptions.remove(&name);
        let (events, dropped) = before.map_or_else(Default::default, |b| (b.events, b.dropped));
        self.serial += 1;
        let held = Subscription {
            sensor_id,
            serial: self.serial,
            interval,
            seq: 0,
            pushed_at: None,
            scheduled: false,
            last: None,
            read_at: None,
            due: true,
            events,
            dropped,
        };
        self.subscriptions.insert(name.clone(), held);
        let answer = json!({ "jsonrpc": "2.0", "id": id, "result": { "interval_ms": kept } });
        // A state sensor is pushed once at once; an events sensor when it
        // has events. The answer goes first.
        self.out.push_back(answer.to_string());
        self.push(&name);
    }

    /// Pushes when the interval allows: at once if it has passed, and never
    /// twice within it.
    fn schedule(&mut self, sensor: &str) {
        let Some(held) = self.subscriptions.get_mut(sensor) else {
            return;
        };
        if held.scheduled {
            return;
        }
        held.scheduled = true;
        let serial = held.serial;
        let last = held.pushed_at.max(held.read_at);
        let wait = last.map_or(Duration::ZERO, |last| {
            (last + held.interval).saturating_duration_since(Instant::now())
        });
        let sensor = sensor.to_owned();
        self.after(wait, Timer::Push { sensor, serial });
    }

    fn push(&mut self, name: &str) {
        let Some(held) = self.subscriptions.get_mut(name) else {
            return;
        };
        let read = {
            let registry = self.client.registry.lock().unwrap();
            let part = registry
                .sensor(name)
                .filter(|(id, _)| *id == held.sensor_id)
                .and_then(|(_, sensor)| sensor.subscribe.as_ref());
            match part.map(|part| &part.reports) {
                Some(Reports::State(read)) => Some(Arc::clone(read)),
                Some(Reports::Events { .. }) => None,
                None => return,
            }
        };
        let limit = self.max_message_bytes;
        let head = format!(
            r#"{{"jsonrpc":"2.0","id":"{}","method":"sense","params":{{"sensor":{},"seq":{},"#,
            uuid::Uuid::new_v4(),
            Value::from(name),
            held.seq + 1
        );
        let Some(read) = read else {
            let mut again = false;
            while !held.events.is_empty() {
                // As many of the oldest as one frame holds; the rest wait
                // for the next interval.
                let mut count = held.events.len();
                let mut frame = String::new();
                while count > 0 {
                    let events: Vec<&str> =
                        held.events.iter().take(count).map(String::as_str).collect();
                    frame = format!(
                        r#"{head}"events":[{}],"dropped":{}}}}}"#,
                        events.join(","),
                        held.dropped
                    );
                    if frame.len() <= limit {
                        break;
                    }
                    count >>= 1;
                }
                if count == 0 {
                    // One event too large for any frame is let go, and
                    // counted.
                    held.events.pop_front();
                    held.dropped += 1;
                    continue;
                }
                self.out.push_back(frame);
                held.events.drain(..count);
                held.dropped = 0;
                held.seq += 1;
                held.pushed_at = Some(Instant::now());
                again = !held.events.is_empty();
                break;
            }
            if again {
                self.schedule(name);
            }
            return;
        };
        if !std::mem::take(&mut held.due) {
            return;
        }
        // A reading that panics is no reading.
        let reading = std::panic::catch_unwind(AssertUnwindSafe(|| read().to_string())).ok();
        let now = Instant::now();
        held.read_at = Some(now);
        // The reading is compared as JSON text with the one last pushed:
        // only a different one goes. One too large for a frame is not sent.
        if let Some(text) = reading.filter(|text| held.last.as_ref() != Some(text)) {
            let frame = format!(r#"{head}"value":{text}}}}}"#);
            if frame.len() <= limit {
                self.out.push_back(frame);
                held.seq += 1;
                held.last = Some(text);
                held.pushed_at = Some(now);
            }
        }
    }
}
