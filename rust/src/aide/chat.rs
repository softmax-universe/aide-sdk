//! The conversation between the person and their cogent: the thread as this
//! client has it, and the delivery of the person's messages.

use std::collections::BTreeMap;
use std::future::Future;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot, watch};

use super::link::{Cmd, Link};
use super::{AideError, Shared, request};

/// Lost answers are retried this many times before the caller hears of them.
const DELIVERY_ATTEMPTS: u32 = 6;
/// A starting workspace is waited for at most this many times, and for at
/// most this long in all.
const STARTING_ATTEMPTS: u32 = 60;
const STARTING_DEADLINE: Duration = Duration::from_secs(600);
/// The shortest wait before a starting workspace is asked again, whatever
/// the relay says.
pub(super) const STARTING_RETRY: Duration = Duration::from_secs(2);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    User,
    Cogent,
}

/// One message of the thread.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Message {
    /// Counts up from 1 within the thread.
    pub seq: u64,
    pub role: Role,
    pub text: String,
    /// When it was said, as the cogent wrote it (RFC 3339).
    pub at: String,
    /// A question from the cogent: the person's next message is the answer.
    pub asks: bool,
}

impl Message {
    fn read(value: &Value) -> Option<Self> {
        let role = match value.get("role")?.as_str()? {
            "user" => Role::User,
            "cogent" => Role::Cogent,
            _ => return None,
        };
        Some(Self {
            seq: value.get("seq")?.as_u64().filter(|seq| *seq >= 1)?,
            role,
            text: value.get("text")?.as_str()?.to_owned(),
            at: value.get("at").and_then(Value::as_str).unwrap_or("").into(),
            asks: value.get("asks").and_then(Value::as_bool) == Some(true),
        })
    }
}

/// How the work on a message ended, when it failed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChatError {
    pub code: String,
    pub message: String,
    pub until: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ChatState {
    /// Whether the cogent is working on a message.
    pub busy: bool,
    /// A short phrase for what it is doing.
    pub activity: Option<String>,
    pub error: Option<ChatError>,
}

/// The chat as it stands.
#[derive(Clone, Debug, Default)]
pub struct ChatSnapshot {
    /// The thread this connection is in, once the cogent has said.
    pub thread: Option<String>,
    /// The thread's messages that this client has read, in order.
    pub messages: Vec<Message>,
    pub state: ChatState,
}

/// What a chat listener is told, in the order it happened.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ChatEvent {
    /// The cogent put this connection in a thread, or in another one: the
    /// messages start over.
    Thread(String),
    /// Messages said before this app connected, oldest first.
    History(Vec<Message>),
    /// A message said since, the person's own included, also when it was
    /// said while the connection was down.
    Message(Message),
    /// `busy`, `activity` or `error` changed.
    State(ChatState),
}

/// The cogent's receipt for a message: it has it, and has not yet answered.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Receipt {
    pub thread: String,
    pub seq: u64,
}

/// One message on its way to the cogent.
struct Outgoing {
    id: String,
    params: Value,
    reply: oneshot::Sender<Result<Receipt, AideError>>,
}

/// The app's handle on the chat. Clones share the one conversation.
#[derive(Clone)]
pub struct Chat {
    shared: Arc<Shared>,
    cmds: mpsc::UnboundedSender<Cmd>,
    outbox: mpsc::UnboundedSender<Outgoing>,
}

impl std::fmt::Debug for Chat {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Chat")
    }
}

impl Chat {
    pub(super) fn start(
        shared: Arc<Shared>,
        cmds: mpsc::UnboundedSender<Cmd>,
        link: watch::Receiver<Link>,
    ) -> Self {
        let (outbox, queued) = mpsc::unbounded_channel();
        tokio::spawn(deliver(queued, cmds.clone(), link));
        Self {
            shared,
            cmds,
            outbox,
        }
    }

    /// Sends the person's message. `context` is an optional JSON object
    /// saying what they have in front of them. If the cogent's newest
    /// message asks something, this is its answer.
    ///
    /// The message is queued when this is called, behind the ones sent
    /// before it, and is delivered whether or not the returned future is
    /// awaited. The future resolves when the cogent has the message, not
    /// when it has answered; the answer arrives as [`ChatEvent`]s, as does
    /// the message itself.
    ///
    /// It is delivered again under one id while the workspace is starting
    /// (for up to ten minutes, sooner when the cogent arrives) and when the
    /// connection fails, no answer comes in 30 seconds or the relay answers
    /// `unavailable` (six tries, backing off). Any other refusal is final,
    /// as when the cogent cannot think now (`inference_unavailable`): the
    /// message was not taken.
    pub fn send(
        &self,
        text: &str,
        context: Option<Value>,
    ) -> impl Future<Output = Result<Receipt, AideError>> + Send + 'static + use<> {
        let mut params = json!({ "text": text });
        let mut refused = None;
        match context {
            Some(Value::Object(context)) => params["context"] = Value::Object(context),
            Some(_) => refused = Some(AideError::new("invalid", "A context is a JSON object.")),
            None => {}
        }
        let (reply, receipt) = oneshot::channel();
        if refused.is_none() {
            let id = uuid::Uuid::new_v4().to_string();
            let _ = self.outbox.send(Outgoing { id, params, reply });
        }
        async move {
            match refused {
                Some(refused) => Err(refused),
                None => receipt.await.unwrap_or_else(|_| Err(closed())),
            }
        }
    }

    /// Stops the work on the thread's newest message. Resolves to whether
    /// there was any.
    pub async fn cancel(&self) -> Result<bool, AideError> {
        let id = uuid::Uuid::new_v4().to_string();
        let answer = request(&self.cmds, None, id, "chat.cancel", json!({}));
        let result = answer.await.unwrap_or_else(|_| Err(closed()))?;
        Ok(result.get("cancelled").and_then(Value::as_bool) == Some(true))
    }

    /// The thread, its messages and the cogent's state, now.
    pub fn snapshot(&self) -> ChatSnapshot {
        self.shared.chat.lock().unwrap().clone()
    }

    /// Everything that happens in the chat from now on. Each call makes a
    /// listener of its own.
    pub fn events(&self) -> mpsc::UnboundedReceiver<ChatEvent> {
        let (listener, events) = mpsc::unbounded_channel();
        self.shared.listeners.lock().unwrap().push(listener);
        events
    }
}

fn closed() -> AideError {
    AideError::lost("The client is closed.")
}

/// The relay could not carry the request, or no answer came: the same
/// request, under its id, may be tried again.
pub(super) fn retryable(error: &AideError) -> bool {
    error.is("transport_unavailable") || error.is("unavailable")
}

/// The pause before a retried request's next try.
pub(super) fn backoff(attempt: u32) -> Duration {
    Duration::from_millis((1000 << attempt.min(4)).min(15_000))
}

/// How long to wait before asking a starting workspace again.
pub(super) fn starting_delay(error: &AideError) -> Duration {
    let asked = error.data.get("retry_after_ms").and_then(Value::as_u64);
    STARTING_RETRY.max(Duration::from_millis(asked.unwrap_or(0)))
}

/// Delivers the person's messages one at a time, in the order they were
/// sent.
async fn deliver(
    mut queued: mpsc::UnboundedReceiver<Outgoing>,
    cmds: mpsc::UnboundedSender<Cmd>,
    mut link: watch::Receiver<Link>,
) {
    while let Some(message) = queued.recv().await {
        let sent = call(&cmds, &mut link, "chat.send", &message.id, &message.params).await;
        let receipt = sent.and_then(|result| {
            let thread = result.get("thread").and_then(Value::as_str);
            let seq = result.get("seq").and_then(Value::as_u64);
            match (thread, seq) {
                (Some(thread), Some(seq)) => Ok(Receipt {
                    thread: thread.to_owned(),
                    seq,
                }),
                _ => Err(AideError::new("failed", "The cogent sent no receipt.")),
            }
        });
        let _ = message.reply.send(receipt);
    }
}

/// `method` under `id` on every delivery, until it is answered or refused.
/// The same id again is safe whatever happened: the cogent treats a repeated
/// id as the same request.
async fn call(
    cmds: &mpsc::UnboundedSender<Cmd>,
    link: &mut watch::Receiver<Link>,
    method: &'static str,
    id: &str,
    params: &Value,
) -> Result<Value, AideError> {
    let (mut attempt, mut starting) = (0, 0);
    let mut started = None;
    loop {
        let bound = link.wait_for(|link| link.closed || link.epoch.is_some());
        let now = *bound.await.map_err(|_| closed())?;
        let Some(epoch) = now.epoch.filter(|_| !now.closed) else {
            return Err(closed());
        };
        let answer = request(cmds, Some(epoch), id.to_owned(), method, params.clone());
        let error = match answer.await.unwrap_or_else(|_| Err(closed())) {
            Ok(result) => return Ok(result),
            Err(error) => error,
        };
        if error.is("starting") {
            let since = *started.get_or_insert_with(Instant::now);
            starting += 1;
            let left = STARTING_DEADLINE.saturating_sub(since.elapsed());
            if starting >= STARTING_ATTEMPTS || left.is_zero() {
                return Err(error);
            }
            // Until the wait is over, the cogent arrives, or the socket
            // ends. Presence can turn true while the request is in flight,
            // which is why the turn was read before it was sent.
            let moved = link
                .wait_for(|link| link.closed || link.epoch != Some(epoch) || link.turn != now.turn);
            let _ = tokio::time::timeout(left.min(starting_delay(&error)), moved).await;
            continue;
        }
        attempt += 1;
        if !retryable(&error) || attempt >= DELIVERY_ATTEMPTS {
            return Err(error);
        }
        let ended = link.wait_for(|link| link.closed);
        let _ = tokio::time::timeout(backoff(attempt), ended).await;
    }
}

/// The thread as this client has it. The connection's task owns it and
/// keeps the shared snapshot in step.
pub(super) struct Thread {
    shared: Arc<Shared>,
    /// How many of the messages said before the app connected to read.
    history: Option<u64>,
    /// The newest message held.
    last_seq: u64,
    /// The newest message there was when this client joined the thread.
    said_before: u64,
    /// Pushed messages past a gap, until the history fills it.
    ahead: BTreeMap<u64, Message>,
}

impl Thread {
    pub fn new(shared: Arc<Shared>, history: Option<u64>) -> Self {
        Self {
            shared,
            history,
            last_seq: 0,
            said_before: 0,
            ahead: BTreeMap::new(),
        }
    }

    /// Where the history is read from.
    pub fn last_seq(&self) -> u64 {
        self.last_seq
    }

    fn tell(&self, event: ChatEvent) {
        let mut listeners = self.shared.listeners.lock().unwrap();
        listeners.retain(|listener| listener.send(event.clone()).is_ok());
    }

    /// The cogent answered a `hello`: the thread it chose, and whether it
    /// is working. The history is read next.
    pub fn greeted(&mut self, chat: &Value) {
        let thread = chat.get("thread").and_then(Value::as_str);
        let known = self.shared.chat.lock().unwrap().thread.clone();
        if thread != known.as_deref() {
            self.said_before = chat.get("last_seq").and_then(Value::as_u64).unwrap_or(0);
            self.last_seq = match self.history {
                Some(newest) => self.said_before.saturating_sub(newest),
                None => 0,
            };
            self.ahead.clear();
            {
                let mut snapshot = self.shared.chat.lock().unwrap();
                snapshot.thread = thread.map(str::to_owned);
                snapshot.messages.clear();
            }
            if let Some(thread) = thread {
                self.tell(ChatEvent::Thread(thread.to_owned()));
            }
        }
        self.set_busy(chat.get("busy").and_then(Value::as_bool));
    }

    fn append(&mut self, added: Vec<Message>) {
        let Some(last) = added.last() else {
            return;
        };
        self.last_seq = last.seq;
        let mut snapshot = self.shared.chat.lock().unwrap();
        snapshot.messages.extend(added.iter().cloned());
        drop(snapshot);
        let (before, since): (Vec<_>, Vec<_>) = added
            .into_iter()
            .partition(|message| message.seq <= self.said_before);
        if !before.is_empty() {
            self.tell(ChatEvent::History(before));
        }
        for message in since {
            self.tell(ChatEvent::Message(message));
        }
    }

    /// Takes pushed messages that now follow the last one; with `all`,
    /// those past a gap the history did not fill.
    pub fn drain(&mut self, all: bool) {
        let mut added = Vec::new();
        let mut last = self.last_seq;
        while let Some(entry) = self.ahead.first_entry() {
            let seq = *entry.key();
            if seq > last + 1 && !all {
                break;
            }
            let message = entry.remove();
            if seq > last {
                added.push(message);
                last = seq;
            }
        }
        self.append(added);
    }

    /// When `busy` changes without a `chat.state` saying so. Turning idle
    /// ends the activity and keeps the error.
    fn set_busy(&mut self, busy: Option<bool>) {
        let mut snapshot = self.shared.chat.lock().unwrap();
        let Some(busy) = busy.filter(|busy| *busy != snapshot.state.busy) else {
            return;
        };
        snapshot.state.busy = busy;
        if !busy {
            snapshot.state.activity = None;
        }
        let state = snapshot.state.clone();
        drop(snapshot);
        self.tell(ChatEvent::State(state));
    }

    /// One page of the history. Returns whether there is more to read
    /// after it.
    pub fn page(&mut self, page: &Value) -> bool {
        let listed = page.get("messages").and_then(Value::as_array);
        let mut added: Vec<Message> = Vec::new();
        for message in listed.into_iter().flatten().filter_map(Message::read) {
            if message.seq > added.last().map_or(self.last_seq, |last| last.seq) {
                added.push(message);
            }
        }
        let more = page.get("more").and_then(Value::as_bool) == Some(true) && !added.is_empty();
        self.append(added);
        self.set_busy(page.get("busy").and_then(Value::as_bool));
        self.drain(false);
        more
    }

    /// A `chat.message` or a `chat.state`. Returns whether a message was
    /// skipped, so that the history has to be read.
    pub fn notified(&mut self, method: &str, params: &Value) -> bool {
        let thread = params.get("thread").and_then(Value::as_str);
        let known = self.shared.chat.lock().unwrap().thread.clone();
        if thread.is_some() && known.is_some() && thread != known.as_deref() {
            return false;
        }
        if method == "chat.state" {
            let text = |value: &Value, key: &str| value.get(key)?.as_str().map(str::to_owned);
            let error = params.get("error").filter(|error| error.is_object());
            let state = ChatState {
                busy: params.get("busy").and_then(Value::as_bool) == Some(true),
                activity: text(params, "activity"),
                error: error.map(|error| ChatError {
                    code: text(error, "code").unwrap_or_default(),
                    message: text(error, "message").unwrap_or_default(),
                    until: text(error, "until"),
                }),
            };
            self.shared.chat.lock().unwrap().state = state.clone();
            self.tell(ChatEvent::State(state));
            return false;
        }
        let Some(message) = params.get("message").and_then(Message::read) else {
            return false;
        };
        if message.seq <= self.last_seq {
            return false;
        }
        if message.seq == self.last_seq + 1 {
            self.append(vec![message]);
            self.drain(false);
            return false;
        }
        self.ahead.insert(message.seq, message);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::super::{Connection, Socket};
    use super::*;
    use std::sync::Mutex;

    fn thread(history: Option<u64>) -> (Thread, mpsc::UnboundedReceiver<ChatEvent>) {
        let (connection, _) = watch::channel(Connection {
            socket: Socket::Connecting,
            present: false,
            ready: false,
            workspace: None,
            error: None,
            episode: None,
        });
        let (listener, events) = mpsc::unbounded_channel();
        let shared = Arc::new(Shared {
            connection,
            chat: Mutex::new(ChatSnapshot::default()),
            listeners: Mutex::new(vec![listener]),
        });
        (Thread::new(shared, history), events)
    }

    fn said(seq: u64, role: &str, text: &str) -> Value {
        json!({ "seq": seq, "role": role, "text": text, "at": "2026-12-04T19:02:11Z" })
    }

    fn told(events: &mut mpsc::UnboundedReceiver<ChatEvent>) -> Vec<String> {
        let mut told = Vec::new();
        while let Ok(event) = events.try_recv() {
            told.push(match event {
                ChatEvent::Thread(thread) => format!("thread {thread}"),
                ChatEvent::History(messages) => {
                    let seqs: Vec<String> = messages.iter().map(|m| m.seq.to_string()).collect();
                    format!("history {}", seqs.join(","))
                }
                ChatEvent::Message(message) => format!("message {}", message.seq),
                ChatEvent::State(state) => format!("busy {}", state.busy),
            });
        }
        told
    }

    #[test]
    fn what_was_said_before_is_history_and_what_is_said_since_is_a_message() {
        let (mut thread, mut events) = thread(None);
        thread.greeted(&json!({ "thread": "t", "last_seq": 2, "busy": true }));
        assert_eq!(thread.last_seq(), 0);
        let page = json!({
            "messages": [said(1, "user", "Hi"), said(2, "cogent", "Hello"), said(3, "user", "Go on")],
            "more": false,
            "busy": true,
        });
        assert!(!thread.page(&page));
        thread.drain(true);
        assert_eq!(
            told(&mut events),
            ["thread t", "busy true", "history 1,2", "message 3"]
        );
        // The same thread again, after a reconnection, starts nothing over.
        thread.greeted(&json!({ "thread": "t", "last_seq": 4, "busy": false }));
        assert_eq!(thread.last_seq(), 3);
        assert!(!thread.page(&json!({ "messages": [said(4, "cogent", "Done")], "more": false })));
        assert_eq!(told(&mut events), ["busy false", "message 4"]);
        let snapshot = thread.shared.chat.lock().unwrap().clone();
        assert_eq!(snapshot.thread.as_deref(), Some("t"));
        assert_eq!(snapshot.messages.len(), 4);
        assert_eq!(snapshot.messages[1].role, Role::Cogent);
    }

    #[test]
    fn only_the_newest_of_the_history_is_read_when_the_app_says_how_many() {
        let (mut thread, mut events) = thread(Some(2));
        thread.greeted(&json!({ "thread": "t", "last_seq": 10 }));
        assert_eq!(thread.last_seq(), 8);
        thread.page(&json!({ "messages": [said(9, "user", "a"), said(10, "cogent", "b")] }));
        assert_eq!(told(&mut events), ["thread t", "history 9,10"]);

        let (mut none, _) = super::tests::thread(Some(0));
        none.greeted(&json!({ "thread": "t", "last_seq": 10 }));
        assert_eq!(none.last_seq(), 10);
    }

    #[test]
    fn a_skipped_message_waits_for_the_history_and_is_not_told_twice() {
        let (mut thread, mut events) = thread(None);
        thread.greeted(&json!({ "thread": "t", "last_seq": 0 }));
        let push = |seq, text| json!({ "thread": "t", "message": said(seq, "cogent", text) });
        assert!(!thread.notified("chat.message", &push(1, "One")));
        // 2 was not pushed: 3 waits, and the history is to be read.
        assert!(thread.notified("chat.message", &push(3, "Three")));
        assert_eq!(told(&mut events), ["thread t", "message 1"]);
        let page = json!({ "messages": [said(2, "cogent", "Two"), said(3, "cogent", "Three")] });
        thread.page(&page);
        thread.drain(true);
        assert_eq!(told(&mut events), ["message 2", "message 3"]);
        // A message of another thread, an old one and a malformed one.
        let other = json!({ "thread": "u", "message": said(4, "cogent", "Elsewhere") });
        assert!(!thread.notified("chat.message", &other));
        assert!(!thread.notified("chat.message", &push(3, "Three")));
        let odd = json!({ "thread": "t", "message": { "seq": 4, "role": "system", "text": "?" } });
        assert!(!thread.notified("chat.message", &odd));
        assert!(told(&mut events).is_empty());

        // What the history does not list between here and a pushed message
        // does not exist.
        assert!(thread.notified("chat.message", &push(6, "Six")));
        thread.page(&json!({ "messages": [said(4, "user", "Four")] }));
        thread.drain(true);
        assert_eq!(told(&mut events), ["message 4", "message 6"]);
    }

    #[test]
    fn the_cogents_state_is_told_as_it_changes() {
        let (mut thread, mut events) = thread(None);
        thread.greeted(&json!({ "thread": "t", "last_seq": 0, "busy": false }));
        let working = json!({ "thread": "t", "busy": true, "activity": "Thinking" });
        thread.notified("chat.state", &working);
        let failed = json!({
            "thread": "t", "busy": false,
            "error": { "code": "inference_unavailable", "message": "No budget.", "until": "2026-12-05T00:00:00Z" },
        });
        thread.notified("chat.state", &failed);
        let state = thread.shared.chat.lock().unwrap().state.clone();
        assert_eq!(
            state,
            ChatState {
                busy: false,
                activity: None,
                error: Some(ChatError {
                    code: "inference_unavailable".into(),
                    message: "No budget.".into(),
                    until: Some("2026-12-05T00:00:00Z".into()),
                }),
            }
        );
        assert_eq!(told(&mut events), ["thread t", "busy true", "busy false"]);
    }

    #[test]
    fn retries_back_off_and_a_starting_workspace_is_asked_again_after_two_seconds_or_more() {
        let pauses: Vec<u64> = (1..6).map(|n| backoff(n).as_millis() as u64).collect();
        assert_eq!(pauses, [2000, 4000, 8000, 15_000, 15_000]);
        let starting = AideError::new("starting", "Waking.");
        assert_eq!(starting_delay(&starting), Duration::from_secs(2));
        let later = starting.clone().with("retry_after_ms", 5000);
        assert_eq!(starting_delay(&later), Duration::from_secs(5));
        assert!(retryable(&AideError::lost("Gone.")));
        assert!(retryable(&AideError::new("unavailable", "Try again.")));
        assert!(!retryable(&starting));
        assert!(!retryable(&AideError::new("paused", "Paused.")));
    }
}
