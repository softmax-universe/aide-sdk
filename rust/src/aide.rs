//! The app end of AIDE 2. `PROTOCOL.md` at the root of this repository is the
//! whole protocol: four verbs (chat, act, subscribe, pull) and a registration
//! of the app's sensors and actuators.
//!
//! An app calls [`connect`], registers what it has with [`Aide::sensor`] and
//! [`Aide::actuator`], and talks through [`Aide::chat`]. Everything on the
//! wire is this module's work: the credential frame, the binding, `hello` and
//! when it is sent again, subscriptions and their timing, answers to the
//! cogent's requests, the chat's history, retries, and connecting again after
//! every loss.

mod chat;
mod link;

use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use serde_json::{Map, Value, json};
use tokio::sync::{mpsc, oneshot, watch};

pub use chat::{Chat, ChatError, ChatEvent, ChatSnapshot, ChatState, Message, Receipt, Role};

use crate::Endpoints;
use link::Cmd;

/// The guide's limit, from the protocol.
const GUIDE_LIMIT_BYTES: usize = 32 * 1024;
/// How many events a sensor holds between two pushes unless it says.
const DEFAULT_EVENT_BUFFER: usize = 256;

/// A failure with the protocol's kind for it (`invalid`, `busy`, `paused`
/// and so on) or one of this client's own: `transport_unavailable` (the
/// connection closed or no answer came in time, so the outcome is unknown)
/// and `unauthorized` (the relay refused the credential).
///
/// An actuator or a pulled sensor refuses by returning one whose kind is
/// `invalid`, `failed`, `forbidden`, `busy`, `not_found` or `too_large`; any
/// other kind is answered as `failed`.
#[derive(Clone, Debug, PartialEq, thiserror::Error)]
#[error("{message}")]
pub struct AideError {
    pub kind: String,
    /// For a person or a model to read.
    pub message: String,
    /// The error's `data` besides its kind, such as `retry_after_ms`,
    /// `reason` or `until`.
    pub data: Map<String, Value>,
}

impl AideError {
    pub fn new(kind: &str, message: impl Into<String>) -> Self {
        Self {
            kind: kind.to_owned(),
            message: message.into(),
            data: Map::new(),
        }
    }

    /// Adds a member to the error's `data`.
    pub fn with(mut self, key: &str, value: impl Into<Value>) -> Self {
        self.data.insert(key.to_owned(), value.into());
        self
    }

    pub fn is(&self, kind: &str) -> bool {
        self.kind == kind
    }

    /// A text member of the error's `data`, such as `reason` or `until`.
    pub fn text(&self, key: &str) -> Option<&str> {
        self.data.get(key)?.as_str()
    }

    pub(crate) fn lost(message: &str) -> Self {
        Self::new("transport_unavailable", message)
    }

    /// The `error` member of an answer.
    pub(crate) fn from_answer(error: &Value) -> Self {
        let mut data = match error.get("data") {
            Some(Value::Object(data)) => data.clone(),
            _ => Map::new(),
        };
        let kind = match data.remove("code") {
            Some(Value::String(kind)) => kind,
            _ if error.get("code").and_then(Value::as_i64) == Some(-32601) => "unsupported".into(),
            _ => "failed".into(),
        };
        let message = error.get("message").and_then(Value::as_str);
        Self {
            kind,
            message: message.unwrap_or("The request was refused.").to_owned(),
            data,
        }
    }
}

/// The program. `id` is the same on every run.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct App {
    pub id: String,
    pub name: Option<String>,
    pub version: Option<String>,
    pub kind: Option<String>,
}

impl App {
    pub fn new(id: &str) -> Self {
        Self {
            id: id.to_owned(),
            ..Self::default()
        }
    }
}

/// The Softmax coworld, and the league in it, that the app is a client of.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Coworld {
    pub id: String,
    pub league: Option<String>,
}

/// What the app says of itself in every `hello`, besides its sensors and
/// actuators.
#[derive(Clone, Debug, Default)]
pub struct Options {
    pub app: App,
    /// Only for an app that is a coworld's client.
    pub coworld: Option<Coworld>,
    /// Prose for the cogent: what the app is, what the person does in it,
    /// how to use its sensors and actuators. At most 32 KiB.
    pub guide: Option<String>,
    /// How many of the messages said before the app connected to read: the
    /// newest that many. `None` reads the whole thread.
    pub history: Option<u64>,
}

type Boxed<T> = Pin<Box<dyn Future<Output = T> + Send>>;
/// An actuator's `run` or a sensor's pulled `read`.
pub(crate) type Run = Arc<dyn Fn(Value) -> Boxed<Result<Value, AideError>> + Send + Sync>;
pub(crate) type Read = Arc<dyn Fn() -> Value + Send + Sync>;

fn boxed<F, Fut>(run: F) -> Run
where
    F: Fn(Value) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Result<Value, AideError>> + Send + 'static,
{
    Arc::new(move |args| Box::pin(run(args)))
}

/// Something the cogent can do in the app.
pub struct Actuator {
    name: String,
    description: String,
    args: Option<Value>,
    result: Option<Value>,
    run: Run,
}

impl Actuator {
    /// `run` does it, and returns what there is to say: any JSON value, or
    /// `Value::Null` for nothing. It gets the arguments as the cogent sent
    /// them (`Value::Null` without any) and is their judge: to refuse, it
    /// returns an [`AideError`]. One `act` is run once, also when the cogent
    /// sends it twice.
    pub fn new<F, Fut>(name: &str, description: &str, run: F) -> Self
    where
        F: Fn(Value) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Value, AideError>> + Send + 'static,
    {
        Self {
            name: name.to_owned(),
            description: description.to_owned(),
            args: None,
            result: None,
            run: boxed(run),
        }
    }

    /// A JSON Schema of what `run` takes. It is advice to the cogent: give
    /// ranges and steps (`minimum`, `maximum`, `multipleOf`, `enum`) where
    /// they exist. This client does not validate against it.
    pub fn args(mut self, schema: Value) -> Self {
        self.args = Some(schema);
        self
    }

    /// A JSON Schema of what `run` returns.
    pub fn result(mut self, schema: Value) -> Self {
        self.result = Some(schema);
        self
    }
}

pub(crate) enum Reports {
    State(Read),
    Events { buffer: usize },
}

pub(crate) struct Subscribe {
    pub min_interval_ms: u64,
    pub reports: Reports,
}

/// Something the cogent can watch (`subscribe`), ask for (`pull`), or both.
/// Give it at least one of [`state`](Self::state), [`events`](Self::events)
/// and [`pull`](Self::pull).
pub struct Sensor {
    name: String,
    description: String,
    value: Option<Value>,
    subscribe: Option<Subscribe>,
    pull: Option<Run>,
    pull_args: Option<Value>,
}

impl Sensor {
    pub fn new(name: &str, description: &str) -> Self {
        Self {
            name: name.to_owned(),
            description: description.to_owned(),
            value: None,
            subscribe: None,
            pull: None,
            pull_args: None,
        }
    }

    /// A JSON Schema of what it reports.
    pub fn value(mut self, schema: Value) -> Self {
        self.value = Some(schema);
        self
    }

    /// Pushed while the cogent is subscribed, where only the newest reading
    /// matters. `read` returns the whole reading, now. It is called when the
    /// cogent subscribes and after [`SensorHandle::changed`], at most once
    /// per interval, on the client's own task: it must not block.
    pub fn state(
        mut self,
        min_interval: Duration,
        read: impl Fn() -> Value + Send + Sync + 'static,
    ) -> Self {
        self.subscribe = Some(Subscribe {
            min_interval_ms: millis(min_interval),
            reports: Reports::State(Arc::new(read)),
        });
        self
    }

    /// Pushed while the cogent is subscribed, where each event matters. Add
    /// them with [`SensorHandle::emit`]. Between two pushes it holds at most
    /// 256 events, or what [`buffer`](Self::buffer) says.
    pub fn events(mut self, min_interval: Duration) -> Self {
        self.subscribe = Some(Subscribe {
            min_interval_ms: millis(min_interval),
            reports: Reports::Events {
                buffer: DEFAULT_EVENT_BUFFER,
            },
        });
        self
    }

    /// How many events are held between two pushes before the oldest are
    /// let go. Call it after [`events`](Self::events).
    pub fn buffer(mut self, events: usize) -> Self {
        if let Some(Subscribe {
            reports: Reports::Events { buffer },
            ..
        }) = &mut self.subscribe
        {
            *buffer = events.max(1);
        }
        self
    }

    /// One reading on request, with arguments: for what is too costly to
    /// push. `read` may take as long as it needs, and refuses as an
    /// actuator does.
    pub fn pull<F, Fut>(mut self, read: F) -> Self
    where
        F: Fn(Value) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Value, AideError>> + Send + 'static,
    {
        self.pull = Some(boxed(read));
        self
    }

    /// A JSON Schema of the arguments a pull takes.
    pub fn pull_args(mut self, schema: Value) -> Self {
        self.pull_args = Some(schema);
        self
    }
}

fn millis(duration: Duration) -> u64 {
    u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
}

/// What the app has registered. The handles add to it and the connection
/// reads it.
#[derive(Default)]
pub(crate) struct Registry {
    /// Tells one registration of a name from a later one of the same name.
    next: u64,
    pub sensors: Vec<(u64, Sensor)>,
    pub actuators: Vec<(u64, Actuator)>,
}

impl Registry {
    pub fn sensor(&self, name: &str) -> Option<&(u64, Sensor)> {
        self.sensors.iter().find(|(_, sensor)| sensor.name == name)
    }

    pub fn run_of(&self, actuator: &str) -> Option<Run> {
        let found = self.actuators.iter().find(|(_, a)| a.name == actuator);
        found.map(|(_, actuator)| Arc::clone(&actuator.run))
    }

    /// The sensors and actuators as a `hello` lists them.
    pub fn listed(&self) -> (Vec<Value>, Vec<Value>) {
        let sensors = self.sensors.iter().map(|(_, sensor)| {
            let mut listed = json!({ "name": sensor.name, "description": sensor.description });
            if let Some(subscribe) = &sensor.subscribe {
                let reports = match subscribe.reports {
                    Reports::State(_) => "state",
                    Reports::Events { .. } => "events",
                };
                listed["subscribe"] =
                    json!({ "reports": reports, "min_interval_ms": subscribe.min_interval_ms });
            }
            if sensor.pull.is_some() {
                listed["pull"] = match &sensor.pull_args {
                    Some(args) => json!({ "args": args }),
                    None => json!({}),
                };
            }
            if let Some(value) = &sensor.value {
                listed["value"] = value.clone();
            }
            listed
        });
        let actuators = self.actuators.iter().map(|(_, actuator)| {
            let mut listed = json!({ "name": actuator.name, "description": actuator.description });
            if let Some(args) = &actuator.args {
                listed["args"] = args.clone();
            }
            if let Some(result) = &actuator.result {
                listed["result"] = result.clone();
            }
            listed
        });
        (sensors.collect(), actuators.collect())
    }
}

/// `^[a-z][a-z0-9_]{0,63}$`
fn name_ok(name: &str) -> bool {
    let mut bytes = name.bytes();
    bytes.next().is_some_and(|b| b.is_ascii_lowercase())
        && name.len() <= 64
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

/// What registering a sensor returns.
#[derive(Clone)]
pub struct SensorHandle {
    name: String,
    id: u64,
    registry: Weak<Mutex<Registry>>,
    cmds: mpsc::UnboundedSender<Cmd>,
}

impl SensorHandle {
    /// A `state` sensor's reading may have changed. Cheap, and safe to call
    /// on every frame: while the cogent is subscribed the client reads at
    /// most once per interval and pushes only a reading whose JSON text
    /// differs from the last one pushed. With no subscription nothing is
    /// read.
    pub fn changed(&self) {
        let _ = self.cmds.send(Cmd::Changed {
            sensor: self.name.clone(),
            id: self.id,
        });
    }

    /// Adds an event to an `events` sensor. Events between two pushes travel
    /// together, in order. It is dropped when the cogent is not subscribed.
    pub fn emit(&self, event: Value) {
        let _ = self.cmds.send(Cmd::Emit {
            sensor: self.name.clone(),
            id: self.id,
            event: event.to_string(),
        });
    }

    /// Takes the sensor out of the registration.
    pub fn remove(&self) {
        let Some(registry) = self.registry.upgrade() else {
            return;
        };
        let mut registry = registry.lock().unwrap();
        let before = registry.sensors.len();
        registry.sensors.retain(|(id, _)| *id != self.id);
        if registry.sensors.len() != before {
            let _ = self.cmds.send(Cmd::Registered);
        }
    }
}

/// What registering an actuator returns.
#[derive(Clone)]
pub struct ActuatorHandle {
    id: u64,
    registry: Weak<Mutex<Registry>>,
    cmds: mpsc::UnboundedSender<Cmd>,
}

impl ActuatorHandle {
    /// Takes the actuator out of the registration.
    pub fn remove(&self) {
        let Some(registry) = self.registry.upgrade() else {
            return;
        };
        let mut registry = registry.lock().unwrap();
        let before = registry.actuators.len();
        registry.actuators.retain(|(id, _)| *id != self.id);
        if registry.actuators.len() != before {
            let _ = self.cmds.send(Cmd::Registered);
        }
    }
}

impl std::fmt::Debug for SensorHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "SensorHandle({})", self.name)
    }
}

impl std::fmt::Debug for ActuatorHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ActuatorHandle")
    }
}

impl std::fmt::Debug for Aide {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Aide({:?})", self.connection())
    }
}

/// Where the one socket to the relay stands.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Socket {
    /// Until the relay binds a socket, and again after each loss.
    Connecting,
    Bound,
    /// The client was closed, or there was no credential to connect with.
    Closed,
}

/// What the relay last said when it refused a request for want of a cogent.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Workspace {
    /// It is being woken. The client keeps asking.
    Starting,
    /// Its owner paused it.
    Paused,
    /// It no longer exists.
    Gone,
}

/// The episode the cogent attached to this connection in its `hello` answer.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AideEpisode {
    pub app_id: String,
    pub trace_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub otel_trace_id: Option<String>,
}

fn episode_id_ok(id: &str) -> bool {
    !id.is_empty() && !id.chars().any(|ch| ch.is_whitespace() || ch.is_control())
}

fn otel_trace_id_ok(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        && id.bytes().any(|b| b != b'0')
}

impl AideEpisode {
    /// Parses and validates an optional `episode` member of a `hello` answer.
    pub(crate) fn from_value(value: &Value) -> Option<Self> {
        if !value.is_object() {
            return None;
        }
        let episode: Self = serde_json::from_value(value.clone()).ok()?;
        episode.is_valid().then_some(episode)
    }

    pub(crate) fn is_valid(&self) -> bool {
        episode_id_ok(&self.app_id)
            && episode_id_ok(&self.trace_id)
            && self.otel_trace_id.as_deref().is_none_or(otel_trace_id_ok)
    }
}

/// What a host can show of the link to the cogent.
#[derive(Clone, Debug, PartialEq)]
pub struct Connection {
    pub socket: Socket,
    /// Whether the cogent is connected to the relay.
    pub present: bool,
    /// Whether the cogent has answered this connection's `hello`: it knows
    /// the app, and chat works.
    pub ready: bool,
    /// `None` once the cogent is back.
    pub workspace: Option<Workspace>,
    /// Why the link is not ready, when it is none of the above: a refused
    /// credential (`unauthorized`), or a `hello` refused for good, as with
    /// the relay's `forbidden`.
    pub error: Option<AideError>,
    /// The episode the cogent attached to this connection in its `hello`
    /// answer, if any.
    pub episode: Option<AideEpisode>,
}

/// What the handles and the connection's task share.
pub(crate) struct Shared {
    pub connection: watch::Sender<Connection>,
    pub chat: Mutex<ChatSnapshot>,
    pub listeners: Mutex<Vec<mpsc::UnboundedSender<ChatEvent>>>,
}

/// An app's link to its person's cogent, made by [`connect`]. It stays
/// connected until it is dropped or [closed](Self::close). The handles it
/// gives out ([`Chat`], [`SensorHandle`], [`ActuatorHandle`]) do not keep it
/// open, so they are what a closure registered here should hold.
pub struct Aide {
    registry: Arc<Mutex<Registry>>,
    cmds: mpsc::UnboundedSender<Cmd>,
    shared: Arc<Shared>,
    chat: Chat,
    task: Option<tokio::task::JoinHandle<()>>,
}

/// Connects an app to the cogent of the workspace `workspace_id`, and keeps
/// it connected. It returns at once; [`Aide::connection`] says how far the
/// connection has got. Call it on a Tokio runtime.
///
/// The socket is `<endpoints.api>/v2/workspaces/<workspace_id>/aide/2/frontend`
/// (`ws:` for an `http:` API). Nothing else is contacted, so `endpoints` and
/// a workspace id are all a local stand-in relay needs.
///
/// `credential` is asked before every connection, the first and each one
/// after a loss, and what it returns is sent as the socket's first frame.
/// When it returns `None` the client stops, and says so in its connection.
pub fn connect(
    endpoints: &Endpoints,
    workspace_id: &str,
    credential: impl Fn() -> Option<String> + Send + Sync + 'static,
    options: Options,
) -> Result<Aide, AideError> {
    if options.app.id.is_empty() {
        return Err(AideError::new("invalid", "An app needs an id."));
    }
    if options
        .guide
        .as_ref()
        .is_some_and(|guide| guide.len() > GUIDE_LIMIT_BYTES)
    {
        return Err(AideError::new(
            "invalid",
            "The guide is longer than 32 KiB.",
        ));
    }
    let url = socket_url(endpoints, workspace_id)?;

    let (cmds, inbox) = mpsc::unbounded_channel();
    let (connection, _) = watch::channel(Connection {
        socket: Socket::Connecting,
        present: false,
        ready: false,
        workspace: None,
        error: None,
        episode: None,
    });
    let shared = Arc::new(Shared {
        connection,
        chat: Mutex::new(ChatSnapshot::default()),
        listeners: Mutex::new(Vec::new()),
    });
    let registry = Arc::new(Mutex::new(Registry::default()));
    let (link, link_seen) = watch::channel(link::Link::default());
    let chat = Chat::start(Arc::clone(&shared), cmds.clone(), link_seen);
    let client = link::Client {
        url,
        tls: link::tls()?,
        credential: Box::new(credential),
        options,
        registry: Arc::clone(&registry),
        inbox,
        cmds: cmds.clone(),
        shared: Arc::clone(&shared),
        link,
    };
    Ok(Aide {
        registry,
        cmds,
        shared,
        chat,
        task: Some(tokio::spawn(client.run())),
    })
}

/// Where the app's socket to the workspace's relay opens.
fn socket_url(endpoints: &Endpoints, workspace_id: &str) -> Result<String, AideError> {
    let workspace = crate::id_segment(workspace_id)
        .map_err(|_| AideError::new("invalid", "That is not a workspace id."))?;
    let path = format!("/v2/workspaces/{workspace}/aide/2/frontend");
    Ok(endpoints.route(&path).replacen("http", "ws", 1))
}

impl Aide {
    /// Adds an actuator to the registration. Once connected, this sends
    /// `hello` again by itself.
    pub fn actuator(&self, actuator: Actuator) -> Result<ActuatorHandle, AideError> {
        let mut registry = self.registry.lock().unwrap();
        let name = &actuator.name;
        if !name_ok(name) {
            let message = format!("An actuator's name cannot be {name:?}.");
            return Err(AideError::new("invalid", message));
        }
        if registry.run_of(name).is_some() {
            let message = format!("There is already an actuator named {name}.");
            return Err(AideError::new("invalid", message));
        }
        registry.next += 1;
        let id = registry.next;
        registry.actuators.push((id, actuator));
        let _ = self.cmds.send(Cmd::Registered);
        Ok(ActuatorHandle {
            id,
            registry: Arc::downgrade(&self.registry),
            cmds: self.cmds.clone(),
        })
    }

    /// Adds a sensor to the registration. Once connected, this sends `hello`
    /// again by itself.
    pub fn sensor(&self, sensor: Sensor) -> Result<SensorHandle, AideError> {
        let mut registry = self.registry.lock().unwrap();
        let name = sensor.name.clone();
        let refused = if !name_ok(&name) {
            Some(format!("A sensor's name cannot be {name:?}."))
        } else if registry.sensor(&name).is_some() {
            Some(format!("There is already a sensor named {name}."))
        } else if sensor.subscribe.is_none() && sensor.pull.is_none() {
            Some(format!(
                "The sensor {name} needs a subscribe part, a pull part or both."
            ))
        } else {
            None
        };
        if let Some(message) = refused {
            return Err(AideError::new("invalid", message));
        }
        registry.next += 1;
        let id = registry.next;
        registry.sensors.push((id, sensor));
        let _ = self.cmds.send(Cmd::Registered);
        Ok(SensorHandle {
            name,
            id,
            registry: Arc::downgrade(&self.registry),
            cmds: self.cmds.clone(),
        })
    }

    /// The conversation between the person and their cogent.
    pub fn chat(&self) -> Chat {
        self.chat.clone()
    }

    /// The link's state now.
    pub fn connection(&self) -> Connection {
        self.shared.connection.borrow().clone()
    }

    /// The link's state, to wait on its changes with.
    pub fn watch_connection(&self) -> watch::Receiver<Connection> {
        self.shared.connection.subscribe()
    }

    /// Connect now instead of after the current pause.
    pub fn reconnect(&self) {
        let _ = self.cmds.send(Cmd::Reconnect);
    }

    /// Closes the socket and ends the client, and returns when both are
    /// done. Dropping the `Aide` does the same without waiting.
    pub async fn close(mut self) {
        let _ = self.cmds.send(Cmd::Close);
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
    }
}

impl Drop for Aide {
    fn drop(&mut self) {
        let _ = self.cmds.send(Cmd::Close);
    }
}

/// One request to the cogent on the socket bound now, or on the socket
/// `epoch` names. The answer is `transport_unavailable` when that socket is
/// not bound, closes, or brings no answer in time.
pub(crate) fn request(
    cmds: &mpsc::UnboundedSender<Cmd>,
    epoch: Option<u64>,
    id: String,
    method: &'static str,
    params: Value,
) -> oneshot::Receiver<Result<Value, AideError>> {
    let (reply, answer) = oneshot::channel();
    let _ = cmds.send(Cmd::Request {
        epoch,
        id,
        method,
        params,
        reply,
    });
    answer
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_lowercase_words_of_at_most_64() {
        for name in ["a", "set_control", "x9", &"a".repeat(64)] {
            assert!(name_ok(name), "{name}");
        }
        for name in ["", "9x", "_x", "Set", "set-control", "é", &"a".repeat(65)] {
            assert!(!name_ok(name), "{name}");
        }
    }

    #[test]
    fn the_socket_opens_under_the_api() {
        let at = |api: &str| {
            let endpoints = Endpoints {
                site: "https://softmax.com".into(),
                api: api.into(),
            };
            socket_url(&endpoints, "ws_1")
        };
        assert_eq!(
            at("https://softmax.com/api/observatory").unwrap(),
            "wss://softmax.com/api/observatory/v2/workspaces/ws_1/aide/2/frontend"
        );
        assert_eq!(
            at("http://127.0.0.1:8787/").unwrap(),
            "ws://127.0.0.1:8787/v2/workspaces/ws_1/aide/2/frontend"
        );
        assert_eq!(
            at("https://staging.example/api/observatory").unwrap(),
            "wss://staging.example/api/observatory/v2/workspaces/ws_1/aide/2/frontend"
        );
        let endpoints = Endpoints {
            site: String::new(),
            api: "http://127.0.0.1:8787".into(),
        };
        assert!(socket_url(&endpoints, "../ws").is_err_and(|error| error.is("invalid")));
    }

    #[test]
    fn a_refusal_keeps_its_kind_and_the_rest_of_its_data() {
        let refused = json!({
            "code": -32000,
            "message": "The cogent cannot think now.",
            "data": { "code": "inference_unavailable", "reason": "budget_exhausted", "until": "2026-12-05T00:00:00Z" },
        });
        let error = AideError::from_answer(&refused);
        assert!(error.is("inference_unavailable"));
        assert_eq!(error.message, "The cogent cannot think now.");
        assert_eq!(error.text("reason"), Some("budget_exhausted"));
        assert_eq!(error.text("until"), Some("2026-12-05T00:00:00Z"));
        assert!(!error.data.contains_key("code"));

        let unknown = AideError::from_answer(&json!({ "code": -32601, "message": "No." }));
        assert!(unknown.is("unsupported"));
        assert!(AideError::from_answer(&json!({})).is("failed"));
    }

    #[test]
    fn a_registration_lists_each_part_a_sensor_has() {
        let mut registry = Registry::default();
        let both = Sensor::new("board", "A board.")
            .value(json!({ "type": "object" }))
            .state(Duration::from_millis(250), || json!({}))
            .pull(|_| async { Ok(Value::Null) })
            .pull_args(json!({ "type": "object" }));
        let events = Sensor::new("clicks", "Clicks.").events(Duration::from_secs(1));
        let pulled = Sensor::new("document", "A document.").pull(|_| async { Ok(Value::Null) });
        registry.sensors = vec![(1, both), (2, events), (3, pulled)];
        let echo = Actuator::new("echo", "Returns its arguments.", |args| async { Ok(args) })
            .args(json!({ "type": "object" }));
        registry.actuators = vec![(4, echo)];
        let (sensors, actuators) = registry.listed();
        assert_eq!(
            sensors,
            [
                json!({
                    "name": "board", "description": "A board.",
                    "subscribe": { "reports": "state", "min_interval_ms": 250 },
                    "pull": { "args": { "type": "object" } },
                    "value": { "type": "object" },
                }),
                json!({
                    "name": "clicks", "description": "Clicks.",
                    "subscribe": { "reports": "events", "min_interval_ms": 1000 },
                }),
                json!({ "name": "document", "description": "A document.", "pull": {} }),
            ]
        );
        assert_eq!(
            actuators,
            [
                json!({ "name": "echo", "description": "Returns its arguments.", "args": { "type": "object" } })
            ]
        );
    }

    #[test]
    fn episode_parses_and_validates_camel_case_fields() {
        let full = json!({
            "appId": "light-vs-dark",
            "traceId": "trc_123",
            "otelTraceId": "0123456789abcdef0123456789abcdef",
            "extra": true
        });
        let parsed = AideEpisode::from_value(&full).unwrap();
        assert_eq!(
            parsed,
            AideEpisode {
                app_id: "light-vs-dark".into(),
                trace_id: "trc_123".into(),
                otel_trace_id: Some("0123456789abcdef0123456789abcdef".into()),
            }
        );
        assert_eq!(
            serde_json::to_value(&parsed).unwrap(),
            json!({
                "appId": "light-vs-dark",
                "traceId": "trc_123",
                "otelTraceId": "0123456789abcdef0123456789abcdef"
            })
        );

        let without_otel = AideEpisode::from_value(&json!({
            "appId": "light-vs-dark",
            "traceId": "trc_456"
        }))
        .unwrap();
        assert_eq!(without_otel.otel_trace_id, None);
        assert_eq!(
            serde_json::to_value(&without_otel).unwrap(),
            json!({ "appId": "light-vs-dark", "traceId": "trc_456" })
        );

        let null_otel = AideEpisode::from_value(&json!({
            "appId": "light\u{feff}dark",
            "traceId": "trc_789",
            "otelTraceId": null
        }))
        .unwrap();
        assert_eq!(null_otel.app_id, "light\u{feff}dark");
        assert_eq!(null_otel.otel_trace_id, None);

        for malformed in [
            json!(null),
            json!("string"),
            json!([]),
            json!(["light-vs-dark", "trc_1", null]),
            json!(["light-vs-dark", "trc_1", "0123456789abcdef0123456789abcdef"]),
            json!({ "appId": "", "traceId": "trc_1" }),
            json!({ "appId": "   ", "traceId": "trc_1" }),
            json!({ "appId": " app", "traceId": "trc_1" }),
            json!({ "appId": "app ", "traceId": "trc_1" }),
            json!({ "appId": "app id", "traceId": "trc_1" }),
            json!({ "appId": "app\nid", "traceId": "trc_1" }),
            json!({ "appId": "app\u{0000}id", "traceId": "trc_1" }),
            json!({ "appId": "app\u{007f}id", "traceId": "trc_1" }),
            json!({ "appId": "app\u{00a0}id", "traceId": "trc_1" }),
            json!({ "appId": "app", "traceId": "" }),
            json!({ "appId": "app", "traceId": "   " }),
            json!({ "appId": "app", "traceId": " trc_1" }),
            json!({ "appId": "app", "traceId": "trc_1 " }),
            json!({ "appId": "app", "traceId": "trc 1" }),
            json!({ "appId": "app", "traceId": "trc\t1" }),
            json!({ "appId": "app", "traceId": "trc\u{001f}1" }),
            json!({ "appId": "app" }),
            json!({ "traceId": "trc_1" }),
            json!({ "appId": "app", "traceId": "trc_1", "otelTraceId": "00000000000000000000000000000000" }),
            json!({ "appId": "app", "traceId": "trc_1", "otelTraceId": "0123456789ABCDEF0123456789ABCDEF" }),
            json!({ "appId": "app", "traceId": "trc_1", "otelTraceId": "0123456789abcdef" }),
            json!({ "appId": "app", "traceId": "trc_1", "otelTraceId": "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz" }),
            json!({ "appId": "app", "traceId": "trc_1", "otelTraceId": 123 }),
        ] {
            assert_eq!(AideEpisode::from_value(&malformed), None, "{malformed}");
        }
    }
}
