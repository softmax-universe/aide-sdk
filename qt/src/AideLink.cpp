#include "softmax_aide/AideLink.h"

#include <QJsonArray>
#include <QJsonDocument>
#include <QNetworkAccessManager>
#include <QNetworkReply>
#include <QNetworkRequest>
#include <QUuid>
#include <QWebSocket>
#if QT_VERSION >= QT_VERSION_CHECK(6, 4, 0)
#include <QWebSocketHandshakeOptions>
#endif

namespace softmax::aide {

namespace {

const QString Subprotocol = QStringLiteral("aide.1.0.0");
// The relay expires a request after 30 seconds; a little longer here so its
// own answer wins when both would fire.
constexpr qint64 CallTimeout = 35'000;
constexpr qint64 OpeningTimeout = 30'000;
constexpr qint64 FirstRetry = 1'000;
constexpr qint64 LastRetry = 30'000;
// The contract's message limit, for a binding frame that names none.
constexpr qint64 DefaultMaxMessageBytes = 1024 * 1024;

AideError refusal(const QString& kind, const QString& message)
{
	AideError error;
	error.kind = kind;
	error.message = message;
	return error;
}

AideError refusalOf(const QJsonObject& error)
{
	const QJsonObject data = error.value(QLatin1String("data")).toObject();
	AideError result;
	result.code = error.value(QLatin1String("code")).toInt(-32603);
	result.kind = data.value(QLatin1String("code")).toString();
	result.message = error.value(QLatin1String("message")).toString(QStringLiteral("The workspace refused the request"));
	result.retryAfterMs = data.value(QLatin1String("retry_after_ms")).toInt();
	result.reason = data.value(QLatin1String("reason")).toString();
	result.until = data.value(QLatin1String("until")).toString();
	return result;
}

// An id in a frame, which JSON-RPC lets be a string or a number.
QString idOf(const QJsonValue& id)
{
	return id.isString() ? id.toString() : QString();
}

} // namespace

QJsonObject AideScope::toJson() const
{
	if (coworld.isEmpty())
	{
		return {{"scope", "workspace"}, {"coworld", QJsonValue::Null}, {"league", QJsonValue::Null}};
	}
	return {{"scope", "coworld"}, {"coworld", coworld}, {"league", league}};
}

AideLink::AideLink(const QString& token, const QString& server, const QString& workspaceId, QObject* parent) :
	QObject(parent),
	m_server(server),
	m_token(token),
	m_workspaceId(workspaceId),
	m_maxMessageBytes(DefaultMaxMessageBytes),
	m_delay(FirstRetry),
	m_network(new QNetworkAccessManager(this))
{
	qRegisterMetaType<softmax::aide::AideError>();
	while (m_server.endsWith(QLatin1Char('/'))) { m_server.chop(1); }
	m_clock.start();
	m_timer.setInterval(250);
	connect(&m_timer, &QTimer::timeout, this, &AideLink::tick);

	bool usable = !m_token.isEmpty();
	for (const QChar character : m_token)
	{
		// One that could not be a request header.
		usable = usable && character.unicode() >= '!' && character.unicode() <= '~';
	}
	if (!usable)
	{
		m_signedOut = true;
		m_status = QStringLiteral("Not signed in to Softmax. Run `softmax login`.");
	}
	else if (!m_server.startsWith(QLatin1String("http://")) && !m_server.startsWith(QLatin1String("https://")))
	{
		// No retry would make this an address.
		m_signedOut = true;
		m_status = QStringLiteral("The Softmax server is not an http(s) address.");
	}
}

AideLink::~AideLink()
{
	close();
}

QString AideLink::newRequestId()
{
	return QUuid::createUuid().toString(QUuid::WithoutBraces);
}

void AideLink::open()
{
	if (m_started || m_closed) { return; }
	m_started = true;
	emit statusChanged(m_status);
	m_timer.start();
	tick();
}

void AideLink::close()
{
	if (m_closed) { return; }
	m_closed = true;
	m_bound = false;
	++m_attempt;
	m_calls.clear();
	m_timer.stop();
	release();
}

void AideLink::setStatus(const QString& status)
{
	if (status == m_status) { return; }
	m_status = status;
	emit statusChanged(m_status);
}

// Lets go of the socket and of a request still under way.
void AideLink::release()
{
	if (QWebSocket* socket = m_socket.data())
	{
		m_socket.clear();
		socket->disconnect(this);
		socket->abort();
		socket->deleteLater();
	}
	if (QNetworkReply* request = m_request.data())
	{
		m_request.clear();
		request->disconnect(this);
		request->abort();
		request->deleteLater();
	}
}

void AideLink::fail(const QString& id, const Call& call, const AideError& error)
{
	if (call.answer) { call.answer(QJsonValue(), &error); }
	if (!m_closed) { emit refused(id, call.name, error); }
}

// Ends the current attempt and schedules the next.
void AideLink::drop(const QString& why)
{
	++m_attempt;
	m_opening = false;
	release();
	const bool wasBound = m_bound;
	m_bound = false;
	if (m_foundWorkspace)
	{
		// It may have been reset since: look it up again.
		m_workspaceId.clear();
	}
	m_retryAt = m_clock.elapsed() + m_delay;
	m_delay = qMin(m_delay * 2, LastRetry);
	// A slot may call back in, so the link is consistent before anything is told.
	const QHash<QString, Call> calls = std::move(m_calls);
	m_calls.clear();
	const AideError closed = refusal(QStringLiteral("closed"), QStringLiteral("The connection to the cogent closed"));
	for (auto call = calls.constBegin(); call != calls.constEnd(); ++call)
	{
		fail(call.key(), call.value(), closed);
	}
	if (m_closed) { return; }
	if (wasBound) { emit lost(why); }
	setStatus(why);
}

void AideLink::send(const QJsonObject& frame)
{
	if (m_socket) { m_socket->sendTextMessage(QString::fromUtf8(QJsonDocument(frame).toJson(QJsonDocument::Compact))); }
}

// One frame to whoever it is for: the call waiting on its id, or the host.
void AideLink::route(const QString& text)
{
	const QJsonDocument document = QJsonDocument::fromJson(text.toUtf8());
	if (!document.isObject()) { return; }
	const QJsonObject frame = document.object();
	const QString name = frame.value(QLatin1String("method")).toString();
	const QString id = idOf(frame.value(QLatin1String("id")));
	if (!name.isEmpty() && !id.isEmpty())
	{
		emit requested(id, name, frame.value(QLatin1String("params")).toObject());
	}
	else if (!name.isEmpty())
	{
		emit notified(name, frame.value(QLatin1String("params")).toObject());
	}
	else if (m_calls.contains(id))
	{
		const Call call = m_calls.take(id);
		if (frame.contains(QLatin1String("error")))
		{
			fail(id, call, refusalOf(frame.value(QLatin1String("error")).toObject()));
			return;
		}
		const QJsonValue result = frame.value(QLatin1String("result"));
		if (call.answer) { call.answer(result, nullptr); }
		if (!m_closed) { emit answered(id, call.name, result); }
	}
}

// Opens the socket to the workspace's relay. Its first frame binds it.
void AideLink::connectSocket()
{
	const int attempt = m_attempt;
	const auto current = [this, attempt] { return m_attempt == attempt && !m_closed; };
	setStatus(QStringLiteral("Connecting to your cogent..."));
	const QUrl url = socketUrl(m_server, m_workspaceId);
	if (!url.isValid() || url.isEmpty())
	{
		drop(QStringLiteral("Softmax sent an unusable identifier"));
		return;
	}
	auto* socket = new QWebSocket(QString(), QWebSocketProtocol::VersionLatest, this);
	m_socket = socket;
	connect(socket, &QWebSocket::connected, this, [this, current] {
		// The socket sends no request header, so its first frame is the
		// credential. The relay binds the connection once it knows whose it is.
		if (current()) { send({{"auth", QJsonObject{{"token", m_token}}}}); }
	});
	connect(socket, &QWebSocket::textMessageReceived, this, [this, current](const QString& text) {
		if (!current()) { return; }
		if (m_bound)
		{
			route(text);
			return;
		}
		const QJsonObject frame = QJsonDocument::fromJson(text.toUtf8()).object();
		if (!frame.value(QLatin1String("binding")).isObject())
		{
			drop(QStringLiteral("The workspace relay did not bind the connection."));
			return;
		}
		m_maxMessageBytes = static_cast<qint64>(frame.value(QLatin1String("binding")).toObject()
			.value(QLatin1String("max_message_bytes")).toDouble(DefaultMaxMessageBytes));
		m_opening = false;
		m_bound = true;
		m_delay = FirstRetry;
		setStatus(QStringLiteral("Connected to your cogent."));
		emit bound();
	});
#if QT_VERSION >= QT_VERSION_CHECK(6, 5, 0)
	connect(socket, &QWebSocket::errorOccurred, this, [this, current, socket](QAbstractSocket::SocketError) {
#else
	connect(socket, QOverload<QAbstractSocket::SocketError>::of(&QWebSocket::error), this,
		[this, current, socket](QAbstractSocket::SocketError) {
#endif
		if (current()) { drop(socket->errorString()); }
	});
	connect(socket, &QWebSocket::disconnected, this, [this, current] {
		if (current()) { drop(QStringLiteral("The connection to your cogent closed.")); }
	});
#if QT_VERSION >= QT_VERSION_CHECK(6, 4, 0)
	QWebSocketHandshakeOptions options;
	options.setSubprotocols({Subprotocol});
	socket->open(url, options);
#else
	QNetworkRequest request(url);
	request.setRawHeader("Sec-WebSocket-Protocol", Subprotocol.toLatin1());
	socket->open(request);
#endif
}

// One request to the platform about the account's workspace.
void AideLink::ask(const QByteArray& verb, const QUrl& url, const QByteArray& body,
	std::function<void(const WorkspaceAnswer&)> answered)
{
	const int attempt = m_attempt;
	QNetworkRequest request(url);
	request.setRawHeader("Authorization", "Bearer " + m_token.toLatin1());
	if (!body.isEmpty()) { request.setHeader(QNetworkRequest::ContentTypeHeader, QByteArrayLiteral("application/json")); }
	QNetworkReply* reply = m_network->sendCustomRequest(request, verb, body);
	m_request = reply;
	connect(reply, &QNetworkReply::finished, this, [this, attempt, reply, answered = std::move(answered)] {
		if (m_attempt != attempt || m_closed) { return; }
		m_request.clear();
		reply->deleteLater();
		const QVariant status = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute);
		if (!status.isValid())
		{
			// No answer at all: the error is the network's.
			drop(reply->errorString());
			return;
		}
		const WorkspaceAnswer answer = workspaceOf(status.toInt(), reply->readAll());
		if (answer.outcome == WorkspaceAnswer::SignedOut)
		{
			m_signedOut = true;
			drop(QStringLiteral("Not signed in to Softmax. Run `softmax login`."));
			return;
		}
		if (answer.outcome == WorkspaceAnswer::Failed)
		{
			drop(answer.message);
			return;
		}
		answered(answer);
	});
}

// One connection, from finding the workspace to the socket's end. A newer
// attempt, or `close`, makes this one's callbacks do nothing.
void AideLink::start()
{
	m_opening = true;
	m_openingAt = m_clock.elapsed();
	if (!m_workspaceId.isEmpty())
	{
		connectSocket();
		return;
	}
	setStatus(QStringLiteral("Finding your cogent..."));
	ask("GET", lookupUrl(m_server), {}, [this](const WorkspaceAnswer& found) {
		if (found.outcome == WorkspaceAnswer::None)
		{
			drop(QStringLiteral("This Softmax account has no cogent yet. Start one at softmax.com."));
			return;
		}
		const auto use = [this](const Workspace& workspace) {
			m_workspaceId = workspace.id;
			m_foundWorkspace = true;
			connectSocket();
		};
		if (!found.workspace.stopped())
		{
			use(found.workspace);
			return;
		}
		setStatus(QStringLiteral("Waking your cogent..."));
		ask("PUT", resumeUrl(m_server, found.workspace), ResumeBody, [this, use](const WorkspaceAnswer& resumed) {
			if (resumed.outcome == WorkspaceAnswer::None)
			{
				drop(QStringLiteral("Softmax resumed no workspace."));
				return;
			}
			use(resumed.workspace);
		});
	});
}

// Moves the link along: the timeouts and the next attempt.
void AideLink::tick()
{
	if (m_closed) { return; }
	const qint64 now = m_clock.elapsed();
	if (m_opening)
	{
		if (now - m_openingAt > OpeningTimeout) { drop(QStringLiteral("Connecting to your cogent timed out.")); }
	}
	else if (m_bound)
	{
		QStringList expired;
		for (auto call = m_calls.constBegin(); call != m_calls.constEnd(); ++call)
		{
			if (now >= call.value().deadline) { expired.append(call.key()); }
		}
		for (const QString& id : expired)
		{
			if (!m_calls.contains(id)) { continue; }
			const Call call = m_calls.take(id);
			fail(id, call, refusal(QStringLiteral("timeout"), QStringLiteral("The cogent did not answer in time")));
		}
	}
	else if (!m_signedOut && now >= m_retryAt)
	{
		start();
	}
}

QString AideLink::call(const QString& name, const QJsonObject& params, Answer answer, const QString& id)
{
	const QString requestId = id.isEmpty() ? newRequestId() : id;
	const QJsonObject frame{{"jsonrpc", "2.0"}, {"id", requestId}, {"method", name}, {"params", params}};
	const QByteArray text = QJsonDocument(frame).toJson(QJsonDocument::Compact);
	Call call{name, m_clock.elapsed() + CallTimeout, std::move(answer)};
	if (!m_bound || !m_socket)
	{
		// Told after this returns, so the caller has the id first.
		QTimer::singleShot(0, this, [this, requestId, call] {
			fail(requestId, call, refusal(QStringLiteral("closed"), QStringLiteral("Not connected to the cogent")));
		});
	}
	else if (text.size() > m_maxMessageBytes)
	{
		QTimer::singleShot(0, this, [this, requestId, call] {
			fail(requestId, call, refusal(QStringLiteral("too_large"), QStringLiteral("That is too large to send to the cogent")));
		});
	}
	else
	{
		m_calls.insert(requestId, call);
		m_socket->sendTextMessage(QString::fromUtf8(text));
	}
	return requestId;
}

bool AideLink::reply(const QString& id, const QJsonObject& answer)
{
	if (!m_bound || !m_socket) { return false; }
	const QJsonObject frame{{"jsonrpc", "2.0"}, {"id", id}, {"result", answer}};
	const QByteArray text = QJsonDocument(frame).toJson(QJsonDocument::Compact);
	if (text.size() > m_maxMessageBytes)
	{
		refuse(id, QStringLiteral("too_large"), QStringLiteral("The answer is %1 bytes, and one message is at most %2.")
			.arg(text.size()).arg(m_maxMessageBytes));
		return false;
	}
	m_socket->sendTextMessage(QString::fromUtf8(text));
	return true;
}

void AideLink::refuse(const QString& id, const QString& kind, const QString& message)
{
	if (!m_bound) { return; }
	send({{"jsonrpc", "2.0"}, {"id", id}, {"error", QJsonObject{
		{"code", -32000}, {"message", message}, {"data", QJsonObject{{"code", kind}}}}}});
}

void AideLink::reject(const QString& id, const QString& message)
{
	if (!m_bound) { return; }
	send({{"jsonrpc", "2.0"}, {"id", id}, {"error", QJsonObject{{"code", -32602}, {"message", message}}}});
}

QString AideLink::sessionOpen(const QString& openId, const AideScope& scope, const QString& clientId,
	const QString& clientKind, const QString& source, Answer answer)
{
	QJsonObject params{{"scope", scope.toJson()}, {"client", QJsonObject{{"id", clientId}, {"kind", clientKind}}}};
	if (!source.isEmpty()) { params.insert("source", source); }
	return call(QStringLiteral("session.open"), params, std::move(answer), openId);
}

QString AideLink::chatSend(const QString& sessionId, const QString& text, const QJsonObject& context,
	Answer answer, const QString& id)
{
	return call(QStringLiteral("chat.send"), {{"session_id", sessionId},
		{"messages", QJsonArray{QJsonObject{{"role", "user"}, {"content", text}}}}, {"context", context}},
		std::move(answer), id);
}

QString AideLink::chatHistory(const QString& sessionId, int limit, int afterSequence, Answer answer)
{
	QJsonObject params{{"session_id", sessionId}, {"limit", limit}};
	if (afterSequence >= 0) { params.insert("after_sequence", afterSequence); }
	return call(QStringLiteral("chat.history"), params, std::move(answer));
}

QString AideLink::chatEvents(const QString& sessionId, const QString& requestId, int attempt, int seq, Answer answer)
{
	return call(QStringLiteral("chat.events"), {{"session_id", sessionId}, {"request_id", requestId},
		{"after", QJsonObject{{"attempt", attempt}, {"seq", seq}}}}, std::move(answer));
}

QString AideLink::chatCancel(const QString& sessionId, const QString& requestId, Answer answer)
{
	return call(QStringLiteral("chat.cancel"), {{"session_id", sessionId}, {"request_id", requestId}}, std::move(answer));
}

QString AideLink::stateGet(const QString& resource, const QString& id, Answer answer)
{
	return call(QStringLiteral("state.get"), {{"resource", resource}, {"id", id}}, std::move(answer));
}

QString AideLink::stateList(const QString& resource, const AideScope& scope, Answer answer)
{
	return call(QStringLiteral("state.list"), {{"resource", resource}, {"scope", scope.toJson()}}, std::move(answer));
}

QString AideLink::taskCancel(const QString& taskId, Answer answer)
{
	return call(QStringLiteral("task.cancel"), {{"task_id", taskId}}, std::move(answer));
}

QString AideLink::approve(const QString& sessionId, const QString& pendingId, bool allow, Answer answer)
{
	return call(QStringLiteral("input.respond"), {{"session_id", sessionId}, {"request_id", pendingId},
		{"response", QJsonObject{{"kind", "approval"}, {"choice", allow ? "once" : "deny"}}}}, std::move(answer));
}

QString AideLink::clarificationResponse(const QString& questionId, const QString& text, const QJsonObject& scope,
	Answer answer)
{
	return call(QStringLiteral("clarification.response"), {{"request_id", questionId}, {"answer", text},
		{"scope", scope}}, std::move(answer));
}

QString AideLink::surfaceEvent(const AideScope& scope, const QJsonObject& data, Answer answer, const QString& id)
{
	return call(QStringLiteral("surface.event"), {{"scope", scope.toJson()}, {"data", data}}, std::move(answer), id);
}

QString AideLink::registerClientGuide(const QString& guide, Answer answer)
{
	return call(QStringLiteral("surface.event"), {{"data", QJsonObject{{"kind", "client_guide"}, {"guide", guide}}}},
		std::move(answer));
}

} // namespace softmax::aide
