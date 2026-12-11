// The app end of AIDE 2 for a Qt program. PROTOCOL.md at the root of this
// repository is the whole protocol: four verbs (chat, act, subscribe, pull)
// and a registration of the app's sensors and actuators.
//
// An app makes an `Aide`, adds its actuators and sensors, calls `open`, and
// draws `chat()`. Everything on the wire is this client's work: the
// credential frame, the binding, `hello` and when it is sent again,
// subscriptions and their intervals, sequence numbers, the answers to `act`,
// `pull`, `subscribe` and `unsubscribe`, the history of the chat, retries
// and reconnection.
//
// Nothing here blocks, and everything happens on the thread the `Aide` lives
// on. The network is Qt's: QWebSocket and QNetworkAccessManager.

#pragma once

#include <QJsonArray>
#include <QJsonObject>
#include <QJsonValue>
#include <QList>
#include <QObject>
#include <QString>
#include <functional>
#include <memory>
#include <optional>

#include "softmax_aide/Workspaces.h"

namespace softmax::aide {

// A failure with the protocol's kind for it (`invalid`, `busy`, `paused`,
// ...) or one of this client's own: `transport_unavailable` (the socket
// closed or no answer came in time, so the outcome is unknown),
// `unauthorized` (Softmax or the relay refused the credential, or there is
// none) and `workspace_missing` (the account has no workspace).
struct AideError
{
	QString kind;
	QString message;  // For a person or a model to read.
	QJsonObject data; // The error's `data` besides its kind: `retry_after_ms`, `reason`, `until`.
};

// What an actuator did or a pull read: a JSON value, or a refusal.
struct AideResult
{
	QJsonValue value = QJsonValue::Undefined; // Undefined: nothing to say.
	std::optional<AideError> error;

	AideResult() = default;
	AideResult(const QJsonValue& value) : value(value) {}
	AideResult(const QJsonObject& value) : value(value) {}
	AideResult(const QJsonArray& value) : value(value) {}

	// A refusal. `kind` is `invalid`, `failed`, `forbidden`, `busy`,
	// `not_found` or `too_large`; any other is answered as `failed`.
	// `data` adds to the error's data, as in `{"retry_after_ms": 500}`.
	static AideResult refused(const QString& kind, const QString& message, const QJsonObject& data = {});

	bool ok() const { return !error.has_value(); }
};

// Takes the answer to one pull, now or later. Only the first call counts.
using AideReply = std::function<void(const AideResult& result)>;

// The program. `id` is the same on every run; the rest may be empty.
struct AideApp
{
	QString id, name, version, kind;
};

// The Softmax coworld, and the league in it, that this app is a client of.
// An app that is no coworld leaves `id` empty.
struct AideCoworld
{
	QString id, league;
};

// Something the cogent can do in the app.
struct AideActuator
{
	QString name; // Unique among the app's actuators; `^[a-z][a-z0-9_]{0,63}$`.
	QString description;
	// JSON Schemas of what `run` takes and returns, or empty. They are advice
	// to the cogent: give ranges and steps (`minimum`, `maximum`,
	// `multipleOf`, `enum`) where they exist. This client never validates
	// against them.
	QJsonObject args, result;
	// Does it, and returns what there is to say. The arguments arrive as the
	// cogent sent them (Undefined when it sent none): check them here, and
	// refuse with `AideResult::refused`. A std::exception thrown is answered
	// as `failed` with its message.
	std::function<AideResult(const QJsonValue& args)> run;
};

// The part of a sensor the cogent subscribes to: pushed while it is
// subscribed, no more often than every `minIntervalMs`.
struct AideSubscribe
{
	enum Reports
	{
		State, // Only the newest reading matters.
		Events // Each event matters.
	};
	Reports reports = State;
	int minIntervalMs = 0;
	// State: the whole reading, now. Called when the cogent subscribes and
	// after `sensorChanged`, at most once per interval.
	std::function<QJsonValue()> read;
	// Events: how many are held between two pushes before the oldest are let go.
	int buffer = 256;

	static AideSubscribe state(int minIntervalMs, std::function<QJsonValue()> read);
	static AideSubscribe events(int minIntervalMs, int buffer = 256);
};

// The part of a sensor the cogent pulls: one reading on request, with
// arguments, for what is too costly to push.
struct AidePull
{
	QJsonObject args; // A JSON Schema of the arguments, or empty.
	// Reads, and calls `reply` once with the reading or a refusal, at once
	// or when the reading is ready. It may take as long as it needs. A reply
	// that comes after the connection that asked has closed is dropped.
	std::function<void(const QJsonValue& args, AideReply reply)> read;

	// A pull that is answered at once.
	static AidePull now(const QJsonObject& args, std::function<AideResult(const QJsonValue& args)> read);
};

// Something the cogent can watch (`subscribe`), ask for (`pull`), or both.
struct AideSensor
{
	QString name; // Unique among the app's sensors; `^[a-z][a-z0-9_]{0,63}$`.
	QString description;
	std::optional<AideSubscribe> subscribe;
	std::optional<AidePull> pull;
	QJsonObject value; // A JSON Schema of what it reports, or empty.
};

// The episode the cogent attached to this connection in its `hello` answer.
struct Episode
{
	QString appId;
	QString traceId;
	std::optional<QString> otelTraceId;

	bool operator==(const Episode& other) const
	{
		return appId == other.appId && traceId == other.traceId && otelTraceId == other.otelTraceId;
	}
	bool operator!=(const Episode& other) const { return !(*this == other); }
};
using AideEpisode = Episode;

// What a host can show of the link to the cogent.
struct AideConnection
{
	enum Socket
	{
		Connecting, // Until the relay binds a socket, and again after each loss.
		Bound,
		Closed // `close` was called, or the options cannot make a connection.
	};
	Socket socket = Closed;
	bool present = false; // Whether the cogent is connected to the relay.
	bool ready = false;   // Whether the cogent has answered this connection's `hello`: chat works.
	// `starting`, `paused` or `gone`: what the relay last said when it refused
	// a request for want of a cogent. Empty once the cogent is back.
	QString workspace;
	// Why the link is not ready, when it is none of those: a refused
	// credential, an account without a workspace, a `hello` refused for good.
	std::optional<AideError> error;
	// The episode the cogent attached to this connection in its `hello` answer, if any.
	std::optional<Episode> episode;
	// Where the link is, in words for the person.
	QString status;
};

// One message of the thread.
struct AideMessage
{
	int seq = 0;
	QString role; // `user` or `cogent`.
	QString text;
	QString at;
	bool asks = false; // A question from the cogent: the person's next message is the answer.
	QJsonObject json;  // The message as it came, with the members this client does not know.
};

// A message sent here that the cogent has not taken yet.
struct AidePendingMessage
{
	QString id;
	QString text;
	QJsonObject context;
	QString at;
	// Why it was not taken. It stays in `pending` until `retry` or `discard`.
	// Absent while delivery is still tried.
	std::optional<AideError> error;
};

struct AideChatState
{
	bool busy = false; // Whether the cogent is working on a message.
	QString activity;  // A short phrase for what it is doing, or empty.
	// How the work on a message ended, when it failed: `kind` is the error's
	// code, and `data` holds `until` when the cogent gave one.
	std::optional<AideError> error;
};

struct AideOptions
{
	AideApp app;
	AideCoworld coworld;
	// Prose for the cogent: what the app is, what the person does in it, how
	// to use its sensors and actuators. At most 32 KiB.
	QString guide;
	// The Softmax server the account's workspace is looked up on.
	QString server = softmaxServer();
	// The workspace to connect to. Empty: the account's own, looked up on
	// `server` before every connection and woken when it is stopped.
	QString workspaceId = qEnvironmentVariable("AIDE_WORKSPACE_ID");
	// A relay to open the socket on in place of Softmax's, as `http(s)://` or
	// `ws(s)://host[:port][/prefix]`: a local stand-in. With it and a
	// workspace id, nothing is asked of Softmax.
	QString relay = qEnvironmentVariable("AIDE_RELAY_URL");
	// The credential, asked before every connection. It is sent as the
	// socket's first frame and in no header or URL of the socket. Null:
	// SOFTMAX_TOKEN, or what `softmax login` saved for `server`.
	std::function<QString()> credential;
};

class Aide;

// The conversation between the person and their cogent. Made by `Aide`.
class AideChat : public QObject
{
	Q_OBJECT
public:
	~AideChat() override;

	// The thread this connection is in, once the cogent has said.
	QString thread() const;
	// The thread's messages, in order.
	const QList<AideMessage>& messages() const;
	// Messages sent here that the cogent has not taken, oldest first.
	const QList<AidePendingMessage>& pending() const;
	const AideChatState& state() const;

	// Sends the person's message and returns its id; `context` says what they
	// have in front of them. The message is in `pending` until the cogent has
	// it, and then arrives in `messages` like any other. It is delivered
	// again under the same id while the workspace starts or the connection
	// fails; a message sent while the workspace sleeps is what wakes it. If
	// the newest cogent message asks, this is the answer.
	QString send(const QString& text, const QJsonObject& context = {});
	// Stops the cogent's work on the thread's newest message.
	void cancel();
	// Sends a failed message in `pending` again. False when there is none with this id.
	bool retry(const QString& id);
	// Drops a message from `pending`.
	void discard(const QString& id);

signals:
	// Each message as it joins `messages`, the person's own included.
	void messageAdded(const softmax::aide::AideMessage& message);
	// `busy`, `activity` or `error` changed.
	void stateChanged(const softmax::aide::AideChatState& state);
	// `thread`, `messages`, `pending` or `state` changed. A host that draws
	// the whole chat draws it again on this.
	void changed();

private:
	friend class Aide;
	class Private;
	explicit AideChat(Aide* aide);
	std::unique_ptr<Private> d;
};

// An app's link to its person's cogent.
class Aide : public QObject
{
	Q_OBJECT
public:
	explicit Aide(const AideOptions& options, QObject* parent = nullptr);
	~Aide() override;

	// Starts connecting, and keeps a connection until `close`: one socket at
	// a time, another with backoff after every loss. Returns at once.
	void open();
	// Ends the link for good.
	void close();
	// Connects now instead of after the current backoff.
	void reconnect();

	const AideConnection& connection() const;
	const std::optional<Episode>& episode() const;
	AideChat* chat() const;

	// Adds to the registration, or takes out of it. After the connection is
	// made a change sends `hello` again by itself; several changes in one turn
	// of the event loop make one `hello`. False, with a warning, for a name
	// that is taken or is not a name, or a sensor with neither part.
	bool addActuator(const AideActuator& actuator);
	bool addSensor(const AideSensor& sensor);
	bool removeActuator(const QString& name);
	bool removeSensor(const QString& name);

	// A state sensor's reading may have changed. Cheap, and safe to call on
	// every frame: while the cogent is subscribed its `read` is called at most
	// once per interval, and only a reading whose JSON text differs from the
	// last one pushed is pushed. Without a subscription nothing is read.
	void sensorChanged(const QString& name);
	// Adds an event to an events sensor. Events between two pushes travel
	// together, in order. One added while the cogent is not subscribed is not
	// kept.
	void sensorEvent(const QString& name, const QJsonValue& event);

signals:
	void connectionChanged(const softmax::aide::AideConnection& connection);
	void episodeChanged(const std::optional<softmax::aide::Episode>& episode);
	// Something went wrong where the protocol has no answer to carry it: a
	// state sensor's `read` threw, or a reading or an event was too large for
	// one frame and was not sent.
	void errorOccurred(const softmax::aide::AideError& error);

private:
	friend class AideChat;
	class Private;
	std::unique_ptr<Private> d;
};

} // namespace softmax::aide

Q_DECLARE_METATYPE(softmax::aide::AideError)
Q_DECLARE_METATYPE(softmax::aide::Episode)
Q_DECLARE_METATYPE(std::optional<softmax::aide::Episode>)
Q_DECLARE_METATYPE(softmax::aide::AideConnection)
Q_DECLARE_METATYPE(softmax::aide::AideMessage)
Q_DECLARE_METATYPE(softmax::aide::AideChatState)
