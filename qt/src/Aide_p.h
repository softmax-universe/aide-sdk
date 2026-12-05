// What the two halves of the client share: the link (Aide.cpp) and the chat
// on it (AideChat.cpp). Not installed.

#pragma once

#include <QByteArray>
#include <QElapsedTimer>
#include <QHash>
#include <QMap>
#include <QPointer>
#include <QStringList>
#include <QTimer>

#include "softmax_aide/Aide.h"

class QNetworkAccessManager;
class QNetworkReply;
class QWebSocket;

namespace softmax::aide {

// The answer to a request this client made: `error` is null and `result`
// the answer, or `error` says why there is none.
using Answer = std::function<void(const QJsonValue& result, const AideError* error)>;

// This side's own time limit on a request it made. The outcome is unknown after it.
constexpr int RequestTimeoutMs = 30'000;
// Lost answers are retried this many times before the caller hears of them.
constexpr int DeliveryAttempts = 6;
// A starting workspace is waited for at most this many times, and for at most this long in all.
constexpr int StartingAttempts = 60;
constexpr qint64 StartingDeadlineMs = 10 * 60'000;
// The shortest wait before a starting workspace is asked again, whatever the relay says.
constexpr int StartingRetryMs = 2000;

// A random UUID, which every request id is.
QString newId();
// The JSON text of any value, a scalar included. Undefined is `null`.
QByteArray jsonText(const QJsonValue& value);
// The relay could not carry the request, or no answer came: the same request, under its id, may be tried again.
bool retryable(const AideError& error);
// How long to wait before delivery `attempt` (from 1) of a request that may be tried again.
int backoffMs(int attempt);
// How long to wait before a starting workspace is asked again.
int startingDelayMs(const AideError& error);

class Aide::Private
{
public:
	Private(Aide* aide, const AideOptions& options);
	~Private();

	// The link.
	void open();
	void close();
	void reconnect();
	void attempt();
	void ask(const QByteArray& verb, const QUrl& url, const QByteArray& body,
		std::function<void(const WorkspaceAnswer&)> answered);
	void connectSocket(const QString& workspaceId);
	void drop(const QString& why, const std::optional<AideError>& error = {});
	void release();
	void received(const QString& text);
	void changeConnection(const std::function<void(AideConnection&)>& change);
	void report(const QString& kind, const QString& message);

	// Requests this client makes.
	// The bound connection, or 0 when none is: a number no other connection has.
	quint64 boundConnection() const { return m_bound ? m_attempt : 0; }
	// How often the relay has announced the cogent on this connection, after its first word on presence.
	int turns() const { return m_turns; }
	// One delivery of a request on the bound connection. The same id again,
	// while the first waits, is sent again and shares its answer. Always
	// answered, and never before this returns.
	void request(const QString& id, const QString& method, const QJsonObject& params, Answer answer);
	void settle(const QString& id, const QJsonValue& result, const AideError* error);
	// The relay said why no cogent took a request: the connection shows it.
	void noteRefusal(const AideError& error);

	// The registration.
	enum Greeting { AtBinding, AtPresence, AtRegistration };
	QJsonObject registration() const;
	void registrationChanged();
	void greet(Greeting why);
	void sendHello(int run, const QJsonObject& body);

	// What the cogent asks and says.
	void requested(const QJsonValue& id, const QString& method, const QJsonObject& params);
	void notified(const QString& method, const QJsonObject& params);
	void act(const QJsonValue& id, const QJsonObject& params);
	void pull(const QJsonValue& id, const QJsonObject& params);
	void subscribe(const QJsonValue& id, const QJsonObject& params);
	QByteArray answerText(const QJsonValue& id, const QJsonObject& result) const;
	QByteArray outcomeText(const QJsonValue& id, const AideResult& outcome, const char* member, bool always) const;
	bool fits(const QByteArray& text) const { return text.size() <= m_maxMessageBytes; }
	void send(const QByteArray& text);

	// One sensor's subscription on one connection.
	struct Subscription
	{
		std::shared_ptr<const AideSensor> sensor;
		double intervalMs = 0;
		qint64 seq = 0;          // The `seq` of the last push; the first is 1.
		qint64 pushedAt, readAt; // On `m_clock`; long ago when there was none.
		QTimer timer;
		// State: the JSON text last pushed, and whether the reading may have changed since.
		QByteArray last;
		bool pushed = false, due = true;
		// Events: the JSON text of each one not pushed yet, and how many older ones were let go.
		QList<QByteArray> events;
		qint64 dropped = 0;
	};
	std::shared_ptr<const AideSensor> sensor(const QString& name) const;
	std::shared_ptr<Subscription> subscription(const QString& name) const;
	void unsubscribe(const QString& name) { m_subscriptions.remove(name); }
	void schedule(const std::shared_ptr<Subscription>& held);
	void push(const std::shared_ptr<Subscription>& held);

	Aide* q;
	AideOptions options;
	AideChat* chat = nullptr;
	AideConnection connection;
	std::optional<AideError> unusable; // Why these options can make no connection.
	QList<std::shared_ptr<const AideSensor>> sensors;
	QList<std::shared_ptr<const AideActuator>> actuators;

private:
	enum Presence { Unknown, Away, Here };
	struct Waiting
	{
		QList<Answer> answers;
		QTimer* timer = nullptr;
	};

	QString m_token;
	QString m_phase;          // What `connection.status` says while the socket is connecting.
	bool m_started = false, m_closed = false, m_bound = false;
	quint64 m_attempt = 0;    // Counts connections: what an older one started is dropped.
	Presence m_present = Unknown;
	int m_turns = 0;
	qint64 m_maxMessageBytes = 0;
	int m_delay;
	QHash<QString, Waiting> m_waiting;
	QHash<QString, std::shared_ptr<Subscription>> m_subscriptions;
	// The answer to each `act` id of this connection, or null while it runs.
	QHash<QByteArray, QByteArray> m_acts;
	QList<QByteArray> m_actOrder;
	// The newest `hello` of this connection.
	struct
	{
		QString id;
		QByteArray text;
		bool answered = false;
		int run = 0, attempts = 0, starting = 0;
		qint64 startedAt = 0;
	} m_hello;
	bool m_helloQueued = false;
	QNetworkAccessManager* m_network;
	QPointer<QWebSocket> m_socket;
	QPointer<QNetworkReply> m_lookup;
	QElapsedTimer m_clock;
	QTimer m_retry, m_opening;
};

class AideChat::Private
{
public:
	Private(AideChat* chat, Aide::Private* link);

	// What the link tells the chat.
	void greeted(const QJsonObject& chat);
	void notified(const QString& method, const QJsonObject& params);
	void bound();
	void presenceTurned();
	void lost();

	void catchUp();
	void readPage(quint64 connection);
	void append(const QList<AideMessage>& added);
	void drain(bool all);
	void setBusy(const QJsonValue& busy);
	void setState(const AideChatState& next);

	// Puts a pending message in line to be delivered.
	void enqueue(const QString& id);
	void deliverNext();
	void deliver();
	void delivered(const QJsonValue& result, const AideError* error);
	void forget(const QString& id);
	int indexOf(const QString& id) const;

	AideChat* q;
	Aide::Private* link;
	QString thread;
	QList<AideMessage> messages;
	QList<AidePendingMessage> pending;
	AideChatState state;

private:
	// Where the delivery of `m_current` is.
	enum Delivery
	{
		Idle,
		InFlight,  // Sent, not answered.
		ForSocket, // Waits for a bound connection.
		ForTurn,   // Waits for the workspace to start: the cogent's arrival, or the relay's delay.
		ForBackoff // Waits before it is tried again.
	};

	int m_lastSeq = 0;
	// Pushed messages past a gap, until the history fills it.
	QMap<int, AideMessage> m_ahead;
	// The connection a history read is under way on, or 0.
	quint64 m_reading = 0;
	bool m_readAgain = false;
	// Messages are delivered one at a time, in the order they were sent.
	QStringList m_queue;
	QString m_current;
	Delivery m_delivery = Idle;
	quint64 m_token = 0; // Counts deliveries: an answer to an older one is dropped.
	int m_attempts = 0, m_starting = 0, m_turnsAtSend = 0;
	qint64 m_startedAt = -1;
	QElapsedTimer m_clock;
	QTimer m_timer;
};

} // namespace softmax::aide
