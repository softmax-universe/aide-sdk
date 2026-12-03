// The frontend side of AIDE 1.0.0 for a Qt program: make a link, call
// `open`, and connect to its signals.
//
// Nothing here blocks. A link finds the account's workspace, wakes it when
// it is stopped, binds a WebSocket to its relay and opens another after
// every loss. AIDE does not replay what a closed connection missed, so read
// state again on each `bound`.
//
// The network is Qt's: QWebSocket and QNetworkAccessManager, on the thread
// the link lives on. This class is only the protocol. The socket offers the
// AIDE subprotocol and sends no request header, which no browser could: it
// says who it is in its first frame.

#pragma once

#include <QElapsedTimer>
#include <QHash>
#include <QJsonObject>
#include <QJsonValue>
#include <QObject>
#include <QPointer>
#include <QString>
#include <QTimer>
#include <functional>

#include "softmax_aide/Workspaces.h"

class QNetworkAccessManager;
class QNetworkReply;
class QWebSocket;

namespace softmax::aide {

// A refused or failed request.
struct AideError
{
	int code = -32000;
	// `error.data.code` (`starting`, `paused`, `forbidden`, ...), or `closed`,
	// `timeout`, `too_large` from here.
	QString kind;
	QString message;
	int retryAfterMs = 0;
	QString reason, until; // With `inference_unavailable`.
};

// Where a session belongs. Without a coworld, the workspace itself.
struct AideScope
{
	QString coworld, league;

	QJsonObject toJson() const;
};

class AideLink : public QObject
{
	Q_OBJECT
public:
	// A call's answer: `error` is null and `result` the answer, or `error`
	// says why there is none.
	using Answer = std::function<void(const QJsonValue& result, const AideError* error)>;

	// A link to the workspace of the account `token` belongs to, or to
	// `workspaceId` when the host already knows it.
	explicit AideLink(const QString& token, const QString& server = softmaxServer(),
		const QString& workspaceId = {}, QObject* parent = nullptr);
	~AideLink() override;

	// Starts the link. Returns at once; `status` says how far it is.
	void open();
	// Ends the link for good. Calls still open get no answer.
	void close();

	bool isBound() const { return m_bound; }           // Calls can be made.
	bool isSignedOut() const { return m_signedOut; }   // Softmax refused the credential. No retry.
	const QString& status() const { return m_status; } // Where the link is, in words for the user.

	// A random UUID, which every AIDE request id must be.
	static QString newRequestId();

	// Makes one request and returns its id. The answer goes to `answer` when
	// one is given, and then to `answered` or `refused`, under that id.
	//
	// State-changing requests are idempotent by id: pass the same `id` again
	// after a `closed` or `timeout` refusal to learn what became of the first.
	// A request over the relay's message limit is refused here as `too_large`,
	// because the relay would close the connection on it.
	QString call(const QString& name, const QJsonObject& params, Answer answer = {}, const QString& id = {});

	// Answers a `requested`. An answer over the relay's message limit, such as
	// a `surface.pull` reading that grew too large, is not sent: the relay
	// would close the connection on it. The request is refused as `too_large`
	// instead, and this returns false.
	bool reply(const QString& id, const QJsonObject& answer);
	// Refuses a `requested`: `unsupported` for one this frontend does not
	// take, `forbidden` when the user declines, and so on.
	void refuse(const QString& id, const QString& kind, const QString& message);
	// Answers a `requested` whose params this frontend cannot use, with why.
	// The contract's refusal kinds say that a request is not taken; this says
	// that this one is wrong.
	void reject(const QString& id, const QString& message);

	// Opens a session, or returns the one `openId` opened before: the request
	// id is the session's identity across restarts. `source` is `user` for a
	// person's chat or `surface` for a session the frontend writes itself.
	QString sessionOpen(const QString& openId, const AideScope& scope, const QString& clientId,
		const QString& clientKind, const QString& source = {}, Answer answer = {});
	// Sends one user message. Its result means AIDE took responsibility for
	// it, not that the cogent has replied.
	QString chatSend(const QString& sessionId, const QString& text, const QJsonObject& context = {},
		Answer answer = {}, const QString& id = {});
	// The session's records after `afterSequence`, oldest first; without one,
	// the newest page, newest first.
	QString chatHistory(const QString& sessionId, int limit, int afterSequence = -1, Answer answer = {});
	// One request's progress events after the cursor.
	QString chatEvents(const QString& sessionId, const QString& requestId, int attempt = 0, int seq = 0,
		Answer answer = {});
	QString chatCancel(const QString& sessionId, const QString& requestId, Answer answer = {});
	QString stateGet(const QString& resource, const QString& id, Answer answer = {});
	QString stateList(const QString& resource, const AideScope& scope, Answer answer = {});
	QString taskCancel(const QString& taskId, Answer answer = {});
	// Answers a pending approval.
	QString approve(const QString& sessionId, const QString& pendingId, bool allow, Answer answer = {});
	// Answers a `clarification.request` taken earlier. `scope` is the
	// question's own, as its params gave it.
	QString clarificationResponse(const QString& questionId, const QString& text, const QJsonObject& scope,
		Answer answer = {});
	// Reports a change in the frontend's own state.
	QString surfaceEvent(const AideScope& scope, const QJsonObject& data, Answer answer = {},
		const QString& id = {});
	// Tells the cogent what this frontend is and what it does with messages.
	// It holds while the workspace's backend stays bound: register it on
	// every `bound` and whenever `aide.presence` reports it present.
	QString registerClientGuide(const QString& guide, Answer answer = {});

signals:
	void bound();                           // A connection is bound: read state again.
	void lost(const QString& why);          // The bound connection ended; another is on its way.
	void statusChanged(const QString& status);
	void answered(const QString& id, const QString& name, const QJsonValue& result);
	void refused(const QString& id, const QString& name, const softmax::aide::AideError& error);
	// Something the workspace says unasked.
	void notified(const QString& name, const QJsonObject& params);
	// Something the workspace asks: `reply`, `refuse` or `reject`. A
	// `surface.act` asks the frontend to change something of its own, and a
	// `surface.pull` asks for a reading of its state, which is the reply.
	void requested(const QString& id, const QString& name, const QJsonObject& params);

private:
	struct Call
	{
		QString name;
		qint64 deadline = 0;
		Answer answer;
	};

	void start();
	void connectSocket();
	void ask(const QByteArray& verb, const QUrl& url, const QByteArray& body,
		std::function<void(const WorkspaceAnswer&)> answered);
	void drop(const QString& why);
	void release();
	void route(const QString& text);
	void tick();
	void setStatus(const QString& status);
	void fail(const QString& id, const Call& call, const AideError& error);
	void send(const QJsonObject& frame);

	QString m_server, m_token, m_workspaceId, m_status;
	bool m_foundWorkspace = false;
	bool m_bound = false, m_signedOut = false, m_closed = false, m_opening = false, m_started = false;
	int m_attempt = 0;
	qint64 m_maxMessageBytes;
	qint64 m_retryAt = 0, m_delay, m_openingAt = 0;
	QHash<QString, Call> m_calls;
	QNetworkAccessManager* m_network;
	QPointer<QWebSocket> m_socket;
	QPointer<QNetworkReply> m_request;
	QElapsedTimer m_clock;
	QTimer m_timer;
};

} // namespace softmax::aide

Q_DECLARE_METATYPE(softmax::aide::AideError)
