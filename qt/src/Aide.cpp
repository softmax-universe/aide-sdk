#include "softmax_aide/Aide.h"

#include <QDebug>
#include <QJsonDocument>
#include <QNetworkAccessManager>
#include <QNetworkReply>
#include <QNetworkRequest>
#include <QRegularExpression>
#include <QUuid>
#include <QWebSocket>
#include <QtMath>
#include <algorithm>
#include <exception>
#include <limits>
#include <utility>
#if QT_VERSION >= QT_VERSION_CHECK(6, 4, 0)
#include <QWebSocketHandshakeOptions>
#endif

#include "Aide_p.h"

namespace softmax::aide {

namespace {

const QString Subprotocol = QStringLiteral("aide.2");
constexpr int OpeningTimeoutMs = 30'000;
constexpr int FirstRetryMs = 1'000;
constexpr int LastRetryMs = 30'000;
constexpr int GuideLimitBytes = 32 * 1024;
// How many answered `act` ids a connection remembers, so that a repeated id is never run twice.
constexpr int RememberedActs = 256;
// Before any push or reading of a subscription.
constexpr qint64 LongAgo = -(qint64(1) << 60);

// The kinds a closure may refuse with. Any other is `failed`.
const QStringList RefusalKinds{QStringLiteral("not_found"), QStringLiteral("invalid"), QStringLiteral("failed"),
	QStringLiteral("forbidden"), QStringLiteral("busy"), QStringLiteral("too_large")};

AideError lost(const QString& message)
{
	return {QStringLiteral("transport_unavailable"), message, {}};
}

// The `error` member of an answer.
AideError refusalOf(const QJsonObject& error)
{
	QJsonObject data = error.value(QLatin1String("data")).toObject();
	QString kind = data.take(QLatin1String("code")).toString();
	if (kind.isEmpty())
	{
		kind = error.value(QLatin1String("code")).toInt() == -32601 ? QStringLiteral("unsupported") : QStringLiteral("failed");
	}
	return {kind, error.value(QLatin1String("message")).toString(QStringLiteral("The request was refused.")), data};
}

QByteArray refusalText(const QJsonValue& id, const QString& kind, const QString& message, QJsonObject data = {})
{
	data.insert(QStringLiteral("code"), kind);
	return QJsonDocument(QJsonObject{{"jsonrpc", "2.0"}, {"id", id}, {"error", QJsonObject{
		{"code", -32000}, {"message", message}, {"data", data}}}}).toJson(QJsonDocument::Compact);
}

bool usableName(const QString& name)
{
	static const QRegularExpression pattern(QStringLiteral("\\A[a-z][a-z0-9_]{0,63}\\z"));
	return pattern.match(name).hasMatch();
}

bool sameError(const std::optional<AideError>& one, const std::optional<AideError>& other)
{
	if (!one || !other) { return !one && !other; }
	return one->kind == other->kind && one->message == other->message && one->data == other->data;
}

bool usableEpisodeId(const QString& id)
{
	if (id.isEmpty()) { return false; }
	for (const QChar ch : id)
	{
		if (ch.isSpace() || ch.category() == QChar::Other_Control) { return false; }
	}
	return true;
}

bool usableOtelTraceId(const QString& id)
{
	if (id.size() != 32) { return false; }
	bool nonZero = false;
	for (const QChar ch : id)
	{
		const ushort code = ch.unicode();
		const bool hex = (code >= '0' && code <= '9') || (code >= 'a' && code <= 'f');
		if (!hex) { return false; }
		if (code != '0') { nonZero = true; }
	}
	return nonZero;
}

std::optional<Episode> parseEpisode(const QJsonValue& value)
{
	if (!value.isObject()) { return std::nullopt; }
	const QJsonObject object = value.toObject();
	const QJsonValue appIdValue = object.value(QLatin1String("appId"));
	const QJsonValue traceIdValue = object.value(QLatin1String("traceId"));
	if (!appIdValue.isString() || !traceIdValue.isString()) { return std::nullopt; }
	const QString appId = appIdValue.toString();
	const QString traceId = traceIdValue.toString();
	if (!usableEpisodeId(appId) || !usableEpisodeId(traceId)) { return std::nullopt; }
	std::optional<QString> otelTraceId;
	const QJsonValue otelValue = object.value(QLatin1String("otelTraceId"));
	if (!otelValue.isUndefined() && !otelValue.isNull())
	{
		if (!otelValue.isString()) { return std::nullopt; }
		const QString otel = otelValue.toString();
		if (!usableOtelTraceId(otel)) { return std::nullopt; }
		otelTraceId = otel;
	}
	return Episode{appId, traceId, otelTraceId};
}

QString statusOf(const AideConnection& connection, const QString& phase)
{
	if (connection.socket == AideConnection::Closed)
	{
		return connection.error ? connection.error->message : QStringLiteral("Not connected to your cogent.");
	}
	if (connection.socket == AideConnection::Connecting) { return phase; }
	if (connection.ready) { return QStringLiteral("Connected to your cogent."); }
	if (connection.workspace == QLatin1String("starting")) { return QStringLiteral("Your cogent is starting..."); }
	if (connection.workspace == QLatin1String("paused")) { return QStringLiteral("Your cogent's workspace is paused."); }
	if (connection.workspace == QLatin1String("gone")) { return QStringLiteral("Your cogent's workspace no longer exists."); }
	if (connection.error) { return connection.error->message; }
	return QStringLiteral("Waiting for your cogent...");
}

} // namespace

QString newId()
{
	return QUuid::createUuid().toString(QUuid::WithoutBraces);
}

QByteArray jsonText(const QJsonValue& value)
{
	// QJsonDocument writes only objects and arrays: a list of the one value, without its brackets.
	const QByteArray listed = QJsonDocument(QJsonArray{value}).toJson(QJsonDocument::Compact);
	return listed.mid(1, listed.size() - 2);
}

bool retryable(const AideError& error)
{
	return error.kind == QLatin1String("transport_unavailable") || error.kind == QLatin1String("unavailable");
}

int backoffMs(int attempt)
{
	return qMin(1000 << qMin(attempt, 10), 15'000);
}

int startingDelayMs(const AideError& error)
{
	return qMax(StartingRetryMs, error.data.value(QLatin1String("retry_after_ms")).toInt());
}

AideResult AideResult::refused(const QString& kind, const QString& message, const QJsonObject& data)
{
	AideResult result;
	result.error = AideError{kind, message, data};
	return result;
}

AideSubscribe AideSubscribe::state(int minIntervalMs, std::function<QJsonValue()> read)
{
	AideSubscribe part;
	part.reports = State;
	part.minIntervalMs = minIntervalMs;
	part.read = std::move(read);
	return part;
}

AideSubscribe AideSubscribe::events(int minIntervalMs, int buffer)
{
	AideSubscribe part;
	part.reports = Events;
	part.minIntervalMs = minIntervalMs;
	part.buffer = buffer;
	return part;
}

AidePull AidePull::now(const QJsonObject& args, std::function<AideResult(const QJsonValue& args)> read)
{
	return {args, [read = std::move(read)](const QJsonValue& given, AideReply reply) { reply(read(given)); }};
}

Aide::Private::Private(Aide* aide, const AideOptions& given) :
	q(aide),
	options(given),
	m_delay(FirstRetryMs),
	m_network(new QNetworkAccessManager(aide))
{
	while (options.server.endsWith(QLatin1Char('/'))) { options.server.chop(1); }
	if (!options.credential)
	{
		const QString server = options.server;
		options.credential = [server] { return softmaxCredential(server); };
	}
	const auto refuse = [this](const QString& why) { unusable = AideError{QStringLiteral("invalid"), why, {}}; };
	const bool lookedUp = options.workspaceId.isEmpty();
	if (options.app.id.isEmpty()) { refuse(QStringLiteral("An app needs an id.")); }
	else if (options.guide.toUtf8().size() > GuideLimitBytes) { refuse(QStringLiteral("The guide is longer than 32 KiB.")); }
	else if ((lookedUp || options.relay.isEmpty()) && !options.server.startsWith(QLatin1String("http://"))
		&& !options.server.startsWith(QLatin1String("https://")))
	{
		refuse(QStringLiteral("The Softmax server is not an http(s) address."));
	}
	else if (!lookedUp && socketUrl(options.server, options.workspaceId, options.relay).isEmpty())
	{
		refuse(QStringLiteral("The workspace id or the relay's address cannot make a socket address."));
	}
	m_clock.start();
	m_retry.setSingleShot(true);
	m_opening.setSingleShot(true);
	QObject::connect(&m_retry, &QTimer::timeout, q, [this] { attempt(); });
	QObject::connect(&m_opening, &QTimer::timeout, q, [this] { drop(QStringLiteral("Connecting to your cogent timed out.")); });
	connection.status = statusOf(connection, m_phase);
}

Aide::Private::~Private() = default;

void Aide::Private::open()
{
	if (m_started || m_closed) { return; }
	m_started = true;
	if (unusable)
	{
		qWarning("softmax_aide: %s", qPrintable(unusable->message));
		changeConnection([this](AideConnection& next) { next.error = unusable; });
		return;
	}
	attempt();
}

void Aide::Private::close()
{
	if (m_closed) { return; }
	m_closed = true;
	m_retry.stop();
	drop({});
	changeConnection([](AideConnection& next) { next = AideConnection(); });
}

void Aide::Private::reconnect()
{
	if (m_retry.isActive())
	{
		m_retry.stop();
		attempt();
	}
}

void Aide::Private::changeConnection(const std::function<void(AideConnection&)>& change)
{
	AideConnection next = connection;
	change(next);
	next.status = statusOf(next, m_phase);
	const bool episodeDiff = next.episode != connection.episode;
	if (next.socket == connection.socket && next.present == connection.present && next.ready == connection.ready
		&& next.workspace == connection.workspace && next.status == connection.status
		&& sameError(next.error, connection.error) && !episodeDiff)
	{
		return;
	}
	connection = next;
	const std::optional<Episode> nextEpisode = connection.episode;
	QPointer<Aide> guard(q);
	emit q->connectionChanged(connection);
	if (episodeDiff && guard && connection.episode == nextEpisode) { emit q->episodeChanged(connection.episode); }
}

void Aide::Private::report(const QString& kind, const QString& message)
{
	emit q->errorOccurred(AideError{kind, message, {}});
}

// Lets go of the socket and of a lookup still under way.
void Aide::Private::release()
{
	if (QWebSocket* socket = m_socket.data())
	{
		m_socket.clear();
		socket->disconnect(q);
		socket->abort();
		socket->deleteLater();
	}
	if (QNetworkReply* lookup = m_lookup.data())
	{
		m_lookup.clear();
		lookup->disconnect(q);
		lookup->abort();
		lookup->deleteLater();
	}
}

// Ends the current connection, or the attempt at one, and schedules the next.
void Aide::Private::drop(const QString& why, const std::optional<AideError>& error)
{
	++m_attempt;
	m_opening.stop();
	release();
	m_bound = false;
	m_present = Unknown;
	m_turns = 0;
	// Everything a connection holds ends with it: subscriptions, the acts it remembers, its `hello`.
	m_subscriptions.clear();
	m_acts.clear();
	m_actOrder.clear();
	m_hello = {};
	chat->d->lost();
	// A slot may call back in, so the link is consistent before anyone is told.
	const QHash<QString, Waiting> waiting = std::move(m_waiting);
	m_waiting.clear();
	const AideError closed = lost(QStringLiteral("The connection to your workspace was lost. Your request has not been discarded."));
	for (const Waiting& each : waiting)
	{
		delete each.timer;
		for (const Answer& answer : each.answers) { answer({}, &closed); }
	}
	if (m_closed) { return; }
	m_phase = why;
	changeConnection([&error](AideConnection& next) {
		next.socket = AideConnection::Connecting;
		next.present = false;
		next.ready = false;
		next.workspace.clear();
		next.error = error;
		next.episode.reset();
	});
	m_retry.start(m_delay);
	m_delay = qMin(m_delay * 2, LastRetryMs);
}

// One connection, from the credential to the socket's end. A newer attempt,
// or `close`, makes this one's callbacks do nothing.
void Aide::Private::attempt()
{
	if (m_closed) { return; }
	++m_attempt;
	// Asked before every connection: the person may have signed in since the last.
	m_token = options.credential();
	bool usable = !m_token.isEmpty();
	for (const QChar character : std::as_const(m_token))
	{
		// One that could not be a request header is no credential of Softmax's.
		usable = usable && character.unicode() >= '!' && character.unicode() <= '~';
	}
	if (!usable)
	{
		const QString why = QStringLiteral("Not signed in to Softmax. Run `softmax login`.");
		drop(why, AideError{QStringLiteral("unauthorized"), why, {}});
		return;
	}
	const bool named = !options.workspaceId.isEmpty();
	m_phase = named ? QStringLiteral("Connecting to your cogent...") : QStringLiteral("Finding your cogent...");
	changeConnection([](AideConnection& next) { next.socket = AideConnection::Connecting; });
	m_opening.start(OpeningTimeoutMs);
	if (named)
	{
		connectSocket(options.workspaceId);
		return;
	}
	ask("GET", lookupUrl(options.server), {}, [this](const WorkspaceAnswer& found) {
		if (!found.workspace.stopped())
		{
			connectSocket(found.workspace.id);
			return;
		}
		m_phase = QStringLiteral("Waking your cogent...");
		changeConnection([](AideConnection&) {});
		ask("PUT", resumeUrl(options.server, found.workspace), ResumeBody, [this](const WorkspaceAnswer& resumed) {
			connectSocket(resumed.workspace.id);
		});
	});
}

// One request to the platform about the account's workspace. `answered` is
// called with a workspace that was found; anything else ends the attempt.
void Aide::Private::ask(const QByteArray& verb, const QUrl& url, const QByteArray& body,
	std::function<void(const WorkspaceAnswer&)> answered)
{
	const quint64 attempt = m_attempt;
	QNetworkRequest request(url);
	request.setRawHeader("Authorization", "Bearer " + m_token.toLatin1());
	if (!body.isEmpty()) { request.setHeader(QNetworkRequest::ContentTypeHeader, QByteArrayLiteral("application/json")); }
	QNetworkReply* reply = m_network->sendCustomRequest(request, verb, body);
	m_lookup = reply;
	QObject::connect(reply, &QNetworkReply::finished, q, [this, attempt, reply, answered = std::move(answered)] {
		if (m_attempt != attempt || m_closed) { return; }
		m_lookup.clear();
		reply->deleteLater();
		const QVariant status = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute);
		if (!status.isValid())
		{
			// No answer at all: the error is the network's.
			drop(reply->errorString());
			return;
		}
		const WorkspaceAnswer answer = workspaceOf(status.toInt(), reply->readAll());
		switch (answer.outcome)
		{
		case WorkspaceAnswer::Found:
			answered(answer);
			return;
		case WorkspaceAnswer::SignedOut:
		{
			const QString why = QStringLiteral("Not signed in to Softmax. Run `softmax login`.");
			drop(why, AideError{QStringLiteral("unauthorized"), why, {}});
			return;
		}
		case WorkspaceAnswer::None:
		{
			const QString why = QStringLiteral("This Softmax account has no cogent yet. Start one at softmax.com.");
			drop(why, AideError{QStringLiteral("workspace_missing"), why, {}});
			return;
		}
		case WorkspaceAnswer::Failed:
			drop(answer.message);
			return;
		}
	});
}

// Opens the socket to the workspace's relay. The credential is its first
// frame, and nothing follows until the relay binds it.
void Aide::Private::connectSocket(const QString& workspaceId)
{
	const quint64 attempt = m_attempt;
	const auto current = [this, attempt] { return m_attempt == attempt && !m_closed; };
	m_phase = QStringLiteral("Connecting to your cogent...");
	changeConnection([](AideConnection&) {});
	const QUrl url = socketUrl(options.server, workspaceId, options.relay);
	if (!url.isValid() || url.isEmpty())
	{
		drop(QStringLiteral("Softmax sent an unusable identifier."));
		return;
	}
	auto* socket = new QWebSocket(QString(), QWebSocketProtocol::VersionLatest, q);
	m_socket = socket;
	QObject::connect(socket, &QWebSocket::connected, q, [this, current] {
		if (current()) { send(QJsonDocument(QJsonObject{{"auth", QJsonObject{{"token", m_token}}}}).toJson(QJsonDocument::Compact)); }
	});
	QObject::connect(socket, &QWebSocket::textMessageReceived, q, [this, current](const QString& text) {
		if (current()) { received(text); }
	});
#if QT_VERSION >= QT_VERSION_CHECK(6, 5, 0)
	QObject::connect(socket, &QWebSocket::errorOccurred, q, [this, current, socket](QAbstractSocket::SocketError) {
#else
	QObject::connect(socket, QOverload<QAbstractSocket::SocketError>::of(&QWebSocket::error), q,
		[this, current, socket](QAbstractSocket::SocketError) {
#endif
		if (current()) { drop(socket->errorString()); }
	});
	QObject::connect(socket, &QWebSocket::disconnected, q, [this, current, socket] {
		if (!current()) { return; }
		// The relay closes with 1008 a socket whose credential it does not take. The next try asks for it again.
		if (!m_bound && socket->closeCode() == QWebSocketProtocol::CloseCodePolicyViolated)
		{
			const QString why = QStringLiteral("The relay refused the credential.");
			drop(why, AideError{QStringLiteral("unauthorized"), why, {}});
			return;
		}
		drop(QStringLiteral("The connection to your cogent closed."));
	});
#if QT_VERSION >= QT_VERSION_CHECK(6, 4, 0)
	QWebSocketHandshakeOptions handshake;
	handshake.setSubprotocols({Subprotocol});
	socket->open(url, handshake);
#else
	QNetworkRequest request(url);
	request.setRawHeader("Sec-WebSocket-Protocol", Subprotocol.toLatin1());
	socket->open(request);
#endif
}

void Aide::Private::send(const QByteArray& text)
{
	if (m_socket) { m_socket->sendTextMessage(QString::fromUtf8(text)); }
}

// One frame: the binding, or something for whoever it is for.
void Aide::Private::received(const QString& text)
{
	const QJsonDocument document = QJsonDocument::fromJson(text.toUtf8());
	if (!document.isObject()) { return; }
	const QJsonObject frame = document.object();
	if (!m_bound)
	{
		const QJsonValue limit = frame.value(QLatin1String("binding")).toObject().value(QLatin1String("max_message_bytes"));
		if (!limit.isDouble())
		{
			drop(QStringLiteral("The workspace relay did not bind the connection."));
			return;
		}
		m_maxMessageBytes = static_cast<qint64>(limit.toDouble());
		m_bound = true;
		m_opening.stop();
		m_delay = FirstRetryMs;
		changeConnection([](AideConnection& next) {
			next.socket = AideConnection::Bound;
			next.present = false;
			next.ready = false;
			next.workspace.clear();
			next.error.reset();
			next.episode.reset();
		});
		// `hello` is the first frame after the binding; whatever waited for a connection follows it.
		greet(AtBinding);
		chat->d->bound();
		return;
	}
	if (frame.value(QLatin1String("jsonrpc")).toString() != QLatin1String("2.0")) { return; }
	const QJsonValue id = frame.value(QLatin1String("id"));
	const QJsonValue method = frame.value(QLatin1String("method"));
	const QJsonObject params = frame.value(QLatin1String("params")).toObject();
	if (method.isString())
	{
		// Every frame has an id, so the method alone says which are notifications; every other is a request.
		const QString name = method.toString();
		if (name == QLatin1String("chat.message") || name == QLatin1String("chat.state")
			|| name == QLatin1String("aide.presence")) { notified(name, params); }
		else if (id.isString() || id.isDouble()) { requested(id, name, params); }
	}
	else if (id.isString())
	{
		if (frame.contains(QLatin1String("error")))
		{
			const AideError error = refusalOf(frame.value(QLatin1String("error")).toObject());
			settle(id.toString(), {}, &error);
		}
		else { settle(id.toString(), frame.value(QLatin1String("result")), nullptr); }
	}
}

void Aide::Private::request(const QString& id, const QString& method, const QJsonObject& params, Answer answer)
{
	const auto refuse = [this, &answer](const AideError& error) {
		// Told after this returns, as an answer from the cogent would be.
		QTimer::singleShot(0, q, [answer, error] { answer({}, &error); });
	};
	if (!m_bound || !m_socket) { return refuse(lost(QStringLiteral("There is no connection to your workspace now."))); }
	const QByteArray text = QJsonDocument(QJsonObject{{"jsonrpc", "2.0"}, {"id", id}, {"method", method},
		{"params", params}}).toJson(QJsonDocument::Compact);
	if (!fits(text))
	{
		return refuse({QStringLiteral("too_large"), QStringLiteral("Message too large. Shorten it and send again."), {}});
	}
	send(text);
	const auto existing = m_waiting.find(id);
	if (existing != m_waiting.end())
	{
		existing->answers.append(std::move(answer));
		return;
	}
	Waiting waiting;
	waiting.answers.append(std::move(answer));
	waiting.timer = new QTimer(q);
	waiting.timer->setSingleShot(true);
	QObject::connect(waiting.timer, &QTimer::timeout, q, [this, id] {
		const AideError late = lost(QStringLiteral("Your workspace did not answer in time."));
		settle(id, {}, &late);
	});
	waiting.timer->start(RequestTimeoutMs);
	m_waiting.insert(id, waiting);
}

void Aide::Private::settle(const QString& id, const QJsonValue& result, const AideError* error)
{
	const auto found = m_waiting.find(id);
	if (found == m_waiting.end()) { return; }
	const Waiting waiting = *found;
	m_waiting.erase(found);
	waiting.timer->deleteLater();
	for (const Answer& answer : waiting.answers) { answer(result, error); }
}

void Aide::Private::noteRefusal(const AideError& error)
{
	if (error.kind == QLatin1String("starting") || error.kind == QLatin1String("paused") || error.kind == QLatin1String("gone"))
	{
		changeConnection([&error](AideConnection& next) {
			next.ready = false;
			next.workspace = error.kind;
			next.episode.reset();
		});
	}
}

QJsonObject Aide::Private::registration() const
{
	const auto put = [](QJsonObject& object, const char* key, const QString& value) {
		if (!value.isEmpty()) { object.insert(QLatin1String(key), value); }
	};
	QJsonObject app{{"id", options.app.id}};
	put(app, "name", options.app.name);
	put(app, "version", options.app.version);
	put(app, "kind", options.app.kind);
	QJsonObject body{{"app", app}};
	if (!options.coworld.id.isEmpty())
	{
		QJsonObject coworld{{"id", options.coworld.id}};
		put(coworld, "league", options.coworld.league);
		body.insert(QStringLiteral("coworld"), coworld);
	}
	put(body, "guide", options.guide);
	QJsonArray listedSensors, listedActuators;
	for (const auto& sensor : sensors)
	{
		QJsonObject listed{{"name", sensor->name}, {"description", sensor->description}};
		if (sensor->subscribe)
		{
			listed.insert(QStringLiteral("subscribe"), QJsonObject{
				{"reports", sensor->subscribe->reports == AideSubscribe::State ? "state" : "events"},
				{"min_interval_ms", sensor->subscribe->minIntervalMs}});
		}
		if (sensor->pull)
		{
			QJsonObject pulled;
			if (!sensor->pull->args.isEmpty()) { pulled.insert(QStringLiteral("args"), sensor->pull->args); }
			listed.insert(QStringLiteral("pull"), pulled);
		}
		if (!sensor->value.isEmpty()) { listed.insert(QStringLiteral("value"), sensor->value); }
		listedSensors.append(listed);
	}
	for (const auto& actuator : actuators)
	{
		QJsonObject listed{{"name", actuator->name}, {"description", actuator->description}};
		if (!actuator->args.isEmpty()) { listed.insert(QStringLiteral("args"), actuator->args); }
		if (!actuator->result.isEmpty()) { listed.insert(QStringLiteral("result"), actuator->result); }
		listedActuators.append(listed);
	}
	body.insert(QStringLiteral("sensors"), listedSensors);
	body.insert(QStringLiteral("actuators"), listedActuators);
	return body;
}

// Several changes in one turn of the event loop make one `hello`.
void Aide::Private::registrationChanged()
{
	if (m_helloQueued) { return; }
	m_helloQueued = true;
	QTimer::singleShot(0, q, [this] {
		m_helloQueued = false;
		// With the cogent away there is nobody to tell, and a request would wake the workspace: the `hello`
		// sent when presence turns true carries the registration as it is then.
		if (m_bound && m_present != Away) { greet(AtRegistration); }
	});
}

// Sends `hello`, and again while the workspace is starting or no answer comes. A later `hello` replaces it.
void Aide::Private::greet(Greeting why)
{
	// A `hello` because the relay announced the cogent starts over (the one there now is a new connection); one for a changed registration keeps the
	// subscriptions of the sensors still registered (a removed sensor's ended when it was removed).
	if (why == AtPresence) { m_subscriptions.clear(); }
	const QJsonObject body = registration();
	const QByteArray text = QJsonDocument(body).toJson(QJsonDocument::Compact);
	// An unanswered `hello` that says the same is the same request: it keeps its id.
	if (m_hello.id.isEmpty() || m_hello.answered || m_hello.text != text) { m_hello.id = newId(); }
	m_hello.text = text;
	m_hello.answered = false;
	m_hello.attempts = 0;
	m_hello.starting = 0;
	m_hello.startedAt = m_clock.elapsed();
	sendHello(++m_hello.run, body);
}

void Aide::Private::sendHello(int run, const QJsonObject& body)
{
	const quint64 attempt = m_attempt;
	const auto current = [this, attempt, run] { return m_attempt == attempt && m_bound && m_hello.run == run; };
	request(m_hello.id, QStringLiteral("hello"), body, [this, current, run, body](const QJsonValue& result, const AideError* error) {
		if (!current()) { return; }
		if (!error)
		{
			m_hello.answered = true;
			if (m_present == Away) { return; }
			const QJsonObject bodyResult = result.toObject();
			const std::optional<Episode> episode = parseEpisode(bodyResult.value(QLatin1String("episode")));
			changeConnection([&episode](AideConnection& next) {
				next.ready = true;
				next.workspace.clear();
				next.error.reset();
				next.episode = episode;
			});
			chat->d->greeted(bodyResult.value(QLatin1String("chat")).toObject());
			return;
		}
		int wait = -1;
		if (error->kind == QLatin1String("starting") && ++m_hello.starting < StartingAttempts
			&& m_clock.elapsed() - m_hello.startedAt < StartingDeadlineMs)
		{
			noteRefusal(*error);
			// Presence turning true sends its own `hello`, which replaces this one.
			wait = startingDelayMs(*error);
		}
		else if (retryable(*error) && ++m_hello.attempts < DeliveryAttempts)
		{
			changeConnection([](AideConnection& next) {
				next.ready = false;
				next.episode.reset();
			});
			wait = backoffMs(m_hello.attempts);
		}
		else if (error->kind == QLatin1String("paused") || error->kind == QLatin1String("gone")) { noteRefusal(*error); }
		else
		{
			const AideError refusal = *error;
			changeConnection([&refusal](AideConnection& next) {
				next.ready = false;
				next.error = refusal;
				next.episode.reset();
			});
		}
		if (wait >= 0)
		{
			QTimer::singleShot(wait, q, [this, current, run, body] { if (current()) { sendHello(run, body); } });
		}
	});
}

void Aide::Private::notified(const QString& method, const QJsonObject& params)
{
	if (method == QLatin1String("chat.message") || method == QLatin1String("chat.state"))
	{
		chat->d->notified(method, params);
		return;
	}
	const QJsonValue present = params.value(QLatin1String("present"));
	if (method != QLatin1String("aide.presence") || !present.isBool()) { return; }
	const bool first = m_present == Unknown;
	m_present = present.toBool() ? Here : Away;
	if (m_present == Away)
	{
		// The cogent leaving ends every subscription.
		m_subscriptions.clear();
		if (!first)
		{
			++m_hello.run;
			m_hello.id.clear();
			m_hello.text.clear();
			m_hello.answered = false;
		}
		changeConnection([](AideConnection& next) {
			next.present = false;
			next.ready = false;
			next.episode.reset();
		});
		return;
	}
	// The relay's first word on presence needs no `hello`: the one sent at the binding is already on its way.
	if (first)
	{
		changeConnection([](AideConnection& next) {
			next.present = true;
			next.workspace.clear();
		});
		return;
	}
	changeConnection([](AideConnection& next) {
		next.present = true;
		next.ready = false;
		next.workspace.clear();
		next.episode.reset();
	});
	++m_turns;
	greet(AtPresence);
	// After the `hello`, so that a request that waited for the cogent follows it.
	chat->d->presenceTurned();
}

void Aide::Private::requested(const QJsonValue& id, const QString& method, const QJsonObject& params)
{
	if (method == QLatin1String("act")) { act(id, params); }
	else if (method == QLatin1String("pull")) { pull(id, params); }
	else if (method == QLatin1String("subscribe")) { subscribe(id, params); }
	else if (method == QLatin1String("unsubscribe"))
	{
		unsubscribe(params.value(QLatin1String("sensor")).toString());
		send(answerText(id, {}));
	}
	else { send(refusalText(id, QStringLiteral("unsupported"), QStringLiteral("This app does not know the method %1.").arg(method))); }
}

// The frame that answers a request with `result`, or refuses it when that frame would not fit.
QByteArray Aide::Private::answerText(const QJsonValue& id, const QJsonObject& result) const
{
	const QByteArray text = QJsonDocument(QJsonObject{{"jsonrpc", "2.0"}, {"id", id}, {"result", result}})
		.toJson(QJsonDocument::Compact);
	return fits(text) ? text : refusalText(id, QStringLiteral("too_large"), QStringLiteral("The answer does not fit in one frame."));
}

// The frame that answers a request with what a closure returned: its value
// as `member` of the result (left out when there is none, unless `always`),
// or its refusal.
QByteArray Aide::Private::outcomeText(const QJsonValue& id, const AideResult& outcome, const char* member, bool always) const
{
	if (outcome.error)
	{
		const QString kind = RefusalKinds.contains(outcome.error->kind) ? outcome.error->kind : QStringLiteral("failed");
		return refusalText(id, kind, outcome.error->message, outcome.error->data);
	}
	QJsonObject result;
	if (!outcome.value.isUndefined()) { result.insert(QLatin1String(member), outcome.value); }
	else if (always) { result.insert(QLatin1String(member), QJsonValue::Null); }
	return answerText(id, result);
}

void Aide::Private::act(const QJsonValue& id, const QJsonObject& params)
{
	// A repeated id is the same request: it gets the first answer again, and the actuator is not run again.
	const QByteArray key = jsonText(id);
	const auto before = m_acts.constFind(key);
	if (before != m_acts.constEnd())
	{
		if (!before->isNull()) { send(*before); }
		return;
	}
	m_acts.insert(key, QByteArray());
	m_actOrder.append(key);
	const quint64 connection = m_attempt;
	const QString name = params.value(QLatin1String("actuator")).toString();
	std::shared_ptr<const AideActuator> actuator;
	for (const auto& each : std::as_const(actuators))
	{
		if (each->name == name) { actuator = each; }
	}
	AideResult outcome;
	if (!actuator || !actuator->run)
	{
		outcome = AideResult::refused(QStringLiteral("not_found"), QStringLiteral("This app has no actuator named %1.").arg(name));
	}
	else
	{
		// Nothing a cogent asks for may take the app down: what an actuator throws is its failure.
		try { outcome = actuator->run(params.value(QLatin1String("args"))); }
		catch (const std::exception& error) { outcome = AideResult::refused(QStringLiteral("failed"), QString::fromLocal8Bit(error.what())); }
	}
	// The actuator may have closed the link, or run an event loop in which the connection ended.
	if (m_attempt != connection) { return; }
	const QByteArray text = outcomeText(id, outcome, "result", false);
	m_acts.insert(key, text);
	while (m_actOrder.size() > RememberedActs) { m_acts.remove(m_actOrder.takeFirst()); }
	send(text);
}

void Aide::Private::pull(const QJsonValue& id, const QJsonObject& params)
{
	const QString name = params.value(QLatin1String("sensor")).toString();
	const std::shared_ptr<const AideSensor> pulled = sensor(name);
	if (!pulled || !pulled->pull || !pulled->pull->read)
	{
		send(refusalText(id, QStringLiteral("not_found"), QStringLiteral("This app has no sensor named %1 to pull.").arg(name)));
		return;
	}
	// The reading may be a while in the making. It is answered once, and only on the connection that asked.
	const quint64 connection = m_attempt;
	const auto answered = std::make_shared<bool>(false);
	const AideReply reply = [this, guard = QPointer<Aide>(q), connection, id, answered](const AideResult& outcome) {
		if (*answered) { return; }
		*answered = true;
		if (guard && m_attempt == connection && m_bound) { send(outcomeText(id, outcome, "value", true)); }
	};
	try { pulled->pull->read(params.value(QLatin1String("args")), reply); }
	catch (const std::exception& error) { reply(AideResult::refused(QStringLiteral("failed"), QString::fromLocal8Bit(error.what()))); }
}

std::shared_ptr<const AideSensor> Aide::Private::sensor(const QString& name) const
{
	for (const auto& each : sensors)
	{
		if (each->name == name) { return each; }
	}
	return nullptr;
}

// The subscription to the sensor registered under `name` now, if the cogent holds one.
std::shared_ptr<Aide::Private::Subscription> Aide::Private::subscription(const QString& name) const
{
	const auto held = m_subscriptions.value(name);
	return held && held->sensor == sensor(name) ? held : nullptr;
}

void Aide::Private::subscribe(const QJsonValue& id, const QJsonObject& params)
{
	const QString name = params.value(QLatin1String("sensor")).toString();
	const std::shared_ptr<const AideSensor> subscribed = sensor(name);
	if (!subscribed || !subscribed->subscribe)
	{
		send(refusalText(id, QStringLiteral("not_found"), QStringLiteral("This app has no sensor named %1 to subscribe to.").arg(name)));
		return;
	}
	const QJsonValue asked = params.value(QLatin1String("interval_ms"));
	const bool given = !asked.isUndefined() && !asked.isNull();
	if (given && (!asked.isDouble() || !qIsFinite(asked.toDouble()) || asked.toDouble() < 0))
	{
		send(refusalText(id, QStringLiteral("invalid"), QStringLiteral("interval_ms must be a number of milliseconds, zero or more.")));
		return;
	}
	// A second subscribe replaces the first. Events not pushed yet are still owed.
	const auto before = m_subscriptions.value(name);
	const auto held = std::make_shared<Subscription>();
	held->sensor = subscribed;
	held->intervalMs = qMax(asked.toDouble(0), static_cast<double>(subscribed->subscribe->minIntervalMs));
	held->pushedAt = held->readAt = LongAgo;
	if (before)
	{
		held->events = before->events;
		held->dropped = before->dropped;
	}
	held->timer.setSingleShot(true);
	// A coarse timer may fire early, and a push must never come before its interval is over.
	held->timer.setTimerType(Qt::PreciseTimer);
	QObject::connect(&held->timer, &QTimer::timeout, q, [this, waiting = std::weak_ptr<Subscription>(held)] {
		if (const auto due = waiting.lock()) { push(due); }
	});
	m_subscriptions.insert(name, held);
	send(answerText(id, {{"interval_ms", held->intervalMs}}));
	// A state sensor is pushed once at once; an events sensor when it has events.
	push(held);
}

// Pushes when the interval allows: at once if it has passed, and never twice within it.
void Aide::Private::schedule(const std::shared_ptr<Subscription>& held)
{
	if (held->timer.isActive()) { return; }
	const double wait = static_cast<double>(qMax(held->pushedAt, held->readAt)) + held->intervalMs - m_clock.elapsed();
	// Even with nothing to wait for, a turn later: what the app changes or emits in one turn makes one push.
	held->timer.start(qCeil(qBound(0.0, wait, static_cast<double>(std::numeric_limits<int>::max()))));
}

void Aide::Private::push(const std::shared_ptr<Subscription>& held)
{
	const AideSubscribe& part = *held->sensor->subscribe;
	const QString name = held->sensor->name;
	const auto live = [this, &held, &name] { return m_bound && m_subscriptions.value(name) == held; };
	if (!live()) { return; }
	const QByteArray head = "{\"jsonrpc\":\"2.0\",\"id\":\"" + newId().toUtf8()
		+ "\",\"method\":\"sense\",\"params\":{\"sensor\":" + jsonText(name)
		+ ",\"seq\":" + QByteArray::number(held->seq + 1) + ",";
	if (part.reports == AideSubscribe::State)
	{
		if (!held->due) { return; }
		held->due = false;
		QByteArray text;
		bool read = false;
		try
		{
			if (part.read)
			{
				text = jsonText(part.read());
				read = true;
			}
		}
		catch (const std::exception& error)
		{
			report(QStringLiteral("failed"), QStringLiteral("The sensor %1 could not be read: %2").arg(name, QString::fromLocal8Bit(error.what())));
		}
		if (!live()) { return; }
		held->readAt = m_clock.elapsed();
		// The reading is compared as JSON text with the one last pushed: only a different one goes.
		if (read && (!held->pushed || text != held->last))
		{
			const QByteArray frame = head + "\"value\":" + text + "}}";
			if (fits(frame))
			{
				send(frame);
				++held->seq;
				held->last = text;
				held->pushed = true;
				held->pushedAt = held->readAt;
			}
			else { report(QStringLiteral("too_large"), QStringLiteral("A reading of the sensor %1 does not fit in one frame.").arg(name)); }
		}
		if (held->due) { schedule(held); }
		return;
	}
	while (!held->events.isEmpty())
	{
		// As many of the oldest as one frame holds; the rest wait for the next interval.
		auto count = held->events.size();
		QByteArray frame;
		for (; count > 0; count /= 2)
		{
			frame = head + "\"events\":[" + held->events.mid(0, count).join(',') + "],\"dropped\":"
				+ QByteArray::number(held->dropped) + "}}";
			if (fits(frame)) { break; }
		}
		if (count == 0)
		{
			held->events.removeFirst();
			++held->dropped;
			report(QStringLiteral("too_large"), QStringLiteral("An event of the sensor %1 does not fit in one frame.").arg(name));
			continue;
		}
		send(frame);
		held->events.erase(held->events.begin(), held->events.begin() + count);
		held->dropped = 0;
		++held->seq;
		held->pushedAt = m_clock.elapsed();
		break;
	}
	if (!held->events.isEmpty()) { schedule(held); }
}

Aide::Aide(const AideOptions& options, QObject* parent) :
	QObject(parent),
	d(new Private(this, options))
{
	qRegisterMetaType<softmax::aide::AideError>();
	qRegisterMetaType<softmax::aide::Episode>();
	qRegisterMetaType<std::optional<softmax::aide::Episode>>();
	qRegisterMetaType<softmax::aide::AideConnection>();
	qRegisterMetaType<softmax::aide::AideMessage>();
	qRegisterMetaType<softmax::aide::AideChatState>();
	d->chat = new AideChat(this);
}

Aide::~Aide()
{
	// While everything a slot might ask of this object is still there.
	d->close();
}

void Aide::open() { d->open(); }
void Aide::close() { d->close(); }
void Aide::reconnect() { d->reconnect(); }
const AideConnection& Aide::connection() const { return d->connection; }
const std::optional<Episode>& Aide::episode() const { return d->connection.episode; }
AideChat* Aide::chat() const { return d->chat; }

bool Aide::addActuator(const AideActuator& actuator)
{
	const auto taken = std::any_of(d->actuators.cbegin(), d->actuators.cend(),
		[&actuator](const auto& each) { return each->name == actuator.name; });
	if (!usableName(actuator.name) || taken || !actuator.run)
	{
		qWarning("softmax_aide: an actuator cannot be registered as %s: the name is taken or is not a name, or it has no closure.",
			qPrintable(actuator.name));
		return false;
	}
	d->actuators.append(std::make_shared<const AideActuator>(actuator));
	d->registrationChanged();
	return true;
}

bool Aide::addSensor(const AideSensor& sensor)
{
	const AideSubscribe* part = sensor.subscribe ? &*sensor.subscribe : nullptr;
	const bool whole = (part || sensor.pull) && (!part || part->minIntervalMs >= 0)
		&& (!part || part->reports == AideSubscribe::Events || part->read) && (!sensor.pull || sensor.pull->read);
	if (!usableName(sensor.name) || d->sensor(sensor.name) || !whole)
	{
		qWarning("softmax_aide: a sensor cannot be registered as %s: the name is taken or is not a name, or it lacks a part or a closure.",
			qPrintable(sensor.name));
		return false;
	}
	d->sensors.append(std::make_shared<const AideSensor>(sensor));
	d->registrationChanged();
	return true;
}

bool Aide::removeActuator(const QString& name)
{
	for (auto each = d->actuators.begin(); each != d->actuators.end(); ++each)
	{
		if ((*each)->name != name) { continue; }
		d->actuators.erase(each);
		d->registrationChanged();
		return true;
	}
	return false;
}

bool Aide::removeSensor(const QString& name)
{
	for (auto each = d->sensors.begin(); each != d->sensors.end(); ++each)
	{
		if ((*each)->name != name) { continue; }
		// Its subscription ends here: the `hello` that follows no longer registers it.
		d->unsubscribe(name);
		d->sensors.erase(each);
		d->registrationChanged();
		return true;
	}
	return false;
}

void Aide::sensorChanged(const QString& name)
{
	const auto held = d->subscription(name);
	if (!held || held->sensor->subscribe->reports != AideSubscribe::State) { return; }
	held->due = true;
	d->schedule(held);
}

void Aide::sensorEvent(const QString& name, const QJsonValue& event)
{
	const auto held = d->subscription(name);
	if (!held || held->sensor->subscribe->reports != AideSubscribe::Events) { return; }
	// Taken as it is now, as text.
	held->events.append(jsonText(event));
	if (held->events.size() > qMax(1, held->sensor->subscribe->buffer))
	{
		held->events.removeFirst();
		++held->dropped;
	}
	d->schedule(held);
}

} // namespace softmax::aide
