// The credential and the workspace against a scripted platform API: which
// requests are made, with what credential and body, and what each answer
// becomes. The fixture is a local HTTP server, not Softmax.

#include <QHash>
#include <QTcpServer>
#include <QTcpSocket>

#include "softmax_aide/AideLink.h"
#include "testing.h"

using namespace softmax::aide;

namespace {

const QString Token = QStringLiteral("test-credential");
const QString WorkspaceId = QStringLiteral("58bda2da-38b3-4d5e-9f3a-0c1d2e3f4a5b");
const QString Lookup = QStringLiteral("GET /api/observatory/v2/hermes");
const QString Resume = QStringLiteral("PUT /api/observatory/v2/cogents/ply_1/hermes/lifecycle");
const QString Frontend = QStringLiteral("GET /api/observatory/v2/workspaces/") + WorkspaceId
	+ QStringLiteral("/aide/1.0.0/frontend");

struct Seen
{
	QString call, authorization, protocol;
	QByteArray body;
};

// One exchange per connection, answered from the script or with 501.
class Platform : public QObject
{
public:
	explicit Platform(const QHash<QString, QPair<int, QByteArray>>& routes) : m_routes(routes)
	{
		CHECK(m_listener.listen(QHostAddress::LocalHost));
		connect(&m_listener, &QTcpServer::newConnection, this, [this] {
			while (QTcpSocket* client = m_listener.nextPendingConnection())
			{
				connect(client, &QTcpSocket::readyRead, this, [this, client] { read(client); });
				connect(client, &QTcpSocket::disconnected, client, &QObject::deleteLater);
			}
		});
	}

	QString server() const { return QStringLiteral("http://127.0.0.1:%1/api").arg(m_listener.serverPort()); }

	QStringList calls() const
	{
		QStringList result;
		for (const Seen& seen : m_seen) { result.append(seen.call); }
		return result;
	}

	QList<Seen> m_seen;

private:
	void read(QTcpSocket* client)
	{
		QByteArray& buffer = m_buffers[client];
		buffer += client->readAll();
		const auto head = buffer.indexOf("\r\n\r\n");
		if (head < 0) { return; }
		Seen seen;
		qsizetype length = 0;
		const QList<QByteArray> lines = buffer.left(head).split('\n');
		const QList<QByteArray> first = lines.first().trimmed().split(' ');
		seen.call = QString::fromLatin1(first.value(0) + " " + first.value(1));
		for (const QByteArray& line : lines.mid(1))
		{
			const auto colon = line.indexOf(": ");
			const QByteArray key = line.left(colon).toLower();
			const QString value = QString::fromLatin1(line.mid(colon + 2).trimmed());
			if (key == "authorization") { seen.authorization = value; }
			else if (key == "sec-websocket-protocol") { seen.protocol = value; }
			else if (key == "content-length") { length = value.toLongLong(); }
		}
		if (buffer.size() < head + 4 + length) { return; }
		seen.body = buffer.mid(head + 4, length);
		m_buffers.remove(client);
		m_seen.append(seen);
		const auto route = m_routes.value(seen.call, {501, QByteArrayLiteral(R"({"detail":"The script has no answer"})")});
		client->write("HTTP/1.1 " + QByteArray::number(route.first) + " Scripted\r\nConnection: close\r\nContent-Length: "
			+ QByteArray::number(route.second.size()) + "\r\n\r\n" + route.second);
		client->disconnectFromHost();
	}

	QTcpServer m_listener;
	QHash<QString, QPair<int, QByteArray>> m_routes;
	QHash<QTcpSocket*, QByteArray> m_buffers;
};

// A workspace as the platform sends it, with fields this client ignores.
QByteArray record(const QString& status, const QString& player = QStringLiteral("ply_1"))
{
	return QJsonDocument(QJsonObject{{"provisioning_id", WorkspaceId}, {"player_id", player}, {"status", status},
		{"backend", "hosted"}, {"connected", status == QLatin1String("ready")}, {"can_stop", true}, {"detail", ""}})
		.toJson(QJsonDocument::Compact);
}

void savedCredentials()
{
	// The `softmax` command writes one account credential per server.
	const QString saved = QStringLiteral(
		"player_sessions:\n"
		"  https://softmax.com/api:\n"
		"    active: ply_1\n"
		"    cache:\n"
		"      ply_1:\n"
		"        token: a-player-session\n"
		"tokens:\n"
		"  http://localhost:3102/api: local-credential\n"
		"  'https://softmax.com/api': \"the-credential\"\n");
	CHECK(savedCredential(saved, "https://softmax.com/api") == "the-credential");
	CHECK(savedCredential(saved, "http://localhost:3102/api") == "local-credential");
	CHECK(savedCredential(saved, "https://other.example/api").isEmpty());
	CHECK(savedCredential("", "https://softmax.com/api").isEmpty());
}

void readingAWorkspace()
{
	CHECK(workspaceOf(200, "null").outcome == WorkspaceAnswer::None);
	const WorkspaceAnswer found = workspaceOf(200, record("stopped"));
	CHECK(found.outcome == WorkspaceAnswer::Found);
	CHECK(found.workspace.id == WorkspaceId && found.workspace.playerId == "ply_1");
	CHECK(found.workspace.status == "stopped" && found.workspace.stopped());
	CHECK(!workspaceOf(200, record("ready")).workspace.stopped());
	CHECK(resumeUrl("https://softmax.example/api", found.workspace).toString()
		== "https://softmax.example/api/observatory/v2/cogents/ply_1/hermes/lifecycle");
	// The socket opens on the API's own host for Softmax itself, because
	// softmax.com forwards only an upgrade that carries a credential.
	CHECK(socketUrl(DefaultServer, WorkspaceId).toString()
		== "wss://softmax-api.softmax.com/v2/workspaces/" + WorkspaceId + "/aide/1.0.0/frontend");
	CHECK(socketUrl("http://127.0.0.1:8787/api", WorkspaceId).toString()
		== "ws://127.0.0.1:8787/api/observatory/v2/workspaces/" + WorkspaceId + "/aide/1.0.0/frontend");
	for (const int status : {401, 403})
	{
		CHECK(workspaceOf(status, "{}").outcome == WorkspaceAnswer::SignedOut);
	}
	const WorkspaceAnswer disabled = workspaceOf(409, R"({"detail":"This player is disabled"})");
	CHECK(disabled.outcome == WorkspaceAnswer::Failed);
	CHECK(disabled.message.contains("409") && disabled.message.contains("This player is disabled"));
	// An id that would change a request path is never used.
	CHECK(workspaceOf(200, record("stopped", "ply_1/../../admin")).outcome == WorkspaceAnswer::Failed);
	CHECK(socketUrl("http://127.0.0.1:8787/api", "a/../b").isEmpty());
}

void aLinkFindsAndWakesTheWorkspaceItself()
{
	// The script has no relay, so the upgrade is refused: what matters here is
	// the order of the requests and that the upgrade carries no credential.
	Platform platform({{Lookup, {200, record("suspended")}}, {Resume, {200, record("provisioning")}}});
	AideLink link(Token, platform.server());
	link.open();
	const auto saying = [&link] { return link.status(); };
	settle([&] { return platform.m_seen.size() == 3; }, saying);
	CHECK(platform.calls() == QStringList({Lookup, Resume, Frontend}));
	CHECK(platform.m_seen[0].authorization == "Bearer " + Token);
	CHECK(platform.m_seen[1].authorization == "Bearer " + Token);
	CHECK(platform.m_seen[1].body == R"({"desired_state":"running"})");
	// The upgrade names the protocol and carries no credential: that follows
	// in the socket's first frame.
	CHECK(platform.m_seen[2].authorization.isEmpty());
	CHECK(platform.m_seen[2].protocol == "aide.1.0.0");
	settle([&] { return !link.status().startsWith("Connecting"); }, saying);
	CHECK(!link.isBound() && !link.isSignedOut());
	link.close();
}

void aRunningWorkspaceIsNotResumed()
{
	Platform platform({{Lookup, {200, record("ready")}}});
	AideLink link(Token, platform.server());
	link.open();
	settle([&] { return platform.m_seen.size() == 2; }, [&link] { return link.status(); });
	CHECK(platform.calls() == QStringList({Lookup, Frontend}));
	link.close();
}

void aLinkStopsWhenSoftmaxRefusesTheCredential()
{
	Platform platform({{Lookup, {401, "{}"}}});
	AideLink link(Token, platform.server());
	link.open();
	settle([&] { return link.isSignedOut(); }, [&link] { return link.status(); });
	CHECK(link.status() == "Not signed in to Softmax. Run `softmax login`.");
	idle(1500);
	CHECK(platform.calls() == QStringList({Lookup})); // A refused credential is not retried.
	// Without a credential nothing is asked at all.
	Platform silent({{Lookup, {200, record("ready")}}});
	AideLink unsignedLink(QString(), silent.server());
	unsignedLink.open();
	idle(300);
	CHECK(unsignedLink.isSignedOut() && silent.m_seen.isEmpty());
}

void anAccountWithoutACogentIsTold()
{
	Platform platform({{Lookup, {200, "null"}}});
	AideLink link(Token, platform.server());
	link.open();
	settle([&] { return link.status().contains("no cogent yet"); }, [&link] { return link.status(); });
	CHECK(!link.isSignedOut());
	link.close();
}

void aCredentialThatCouldNotBeAHeaderIsNotSent()
{
	Platform platform({{Lookup, {200, record("ready")}}});
	AideLink link(QStringLiteral("x\r\nHost: elsewhere"), platform.server());
	link.open();
	idle(300);
	CHECK(link.isSignedOut() && platform.m_seen.isEmpty());
}

void aCallBeforeBindingIsRefusedAsClosed()
{
	Platform platform({{Lookup, {200, "null"}}});
	AideLink link(Token, platform.server());
	link.open();
	QString kind;
	const QString id = link.taskCancel("urgent", [&kind](const QJsonValue&, const AideError* error) {
		CHECK(error != nullptr);
		kind = error->kind;
	});
	CHECK(kind.isEmpty()); // The caller has the id before the answer.
	settle([&] { return !kind.isEmpty(); });
	CHECK(kind == "closed" && !id.isEmpty());
	link.close();
}

} // namespace

int main(int argc, char** argv)
{
	QCoreApplication application(argc, argv);
	savedCredentials();
	readingAWorkspace();
	aLinkFindsAndWakesTheWorkspaceItself();
	aRunningWorkspaceIsNotResumed();
	aLinkStopsWhenSoftmaxRefusesTheCredential();
	anAccountWithoutACogentIsTold();
	aCredentialThatCouldNotBeAHeaderIsNotSent();
	aCallBeforeBindingIsRefusedAsClosed();
	std::puts("PASS workspaces: saved credential, lookup, resume, refused credential, no cogent");
	return 0;
}
