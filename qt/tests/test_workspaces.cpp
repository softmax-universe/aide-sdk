// The credential and the workspace against a scripted platform API: which
// requests are made, with what credential and body, and what each answer
// becomes. The fixture is a local HTTP server, not Softmax.

#include <QHash>
#include <QTcpServer>
#include <QTcpSocket>

#include "softmax_aide/Aide.h"
#include "testing.h"

using namespace softmax::aide;

namespace {

const QString Token = QStringLiteral("test-credential");
const QString WorkspaceId = QStringLiteral("58bda2da-38b3-4d5e-9f3a-0c1d2e3f4a5b");
const QString Lookup = QStringLiteral("GET /api/observatory/v2/hermes");
const QString Resume = QStringLiteral("PUT /api/observatory/v2/cogents/ply_1/hermes/lifecycle");
const QString Frontend = QStringLiteral("GET /api/observatory/v2/workspaces/") + WorkspaceId
	+ QStringLiteral("/aide/2/frontend");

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
		== "wss://softmax-api.softmax.com/v2/workspaces/" + WorkspaceId + "/aide/2/frontend");
	CHECK(socketUrl("http://127.0.0.1:8787/api", WorkspaceId).toString()
		== "ws://127.0.0.1:8787/api/observatory/v2/workspaces/" + WorkspaceId + "/aide/2/frontend");
	// A stand-in relay serves the path under its own address, whatever the server is.
	for (const QString& relay : {QStringLiteral("http://127.0.0.1:9000"), QStringLiteral("ws://127.0.0.1:9000/")})
	{
		CHECK(socketUrl(DefaultServer, WorkspaceId, relay).toString()
			== "ws://127.0.0.1:9000/v2/workspaces/" + WorkspaceId + "/aide/2/frontend");
	}
	CHECK(socketUrl(DefaultServer, WorkspaceId, "https://relay.example/prefix").toString()
		== "wss://relay.example/prefix/v2/workspaces/" + WorkspaceId + "/aide/2/frontend");
	CHECK(socketUrl(DefaultServer, WorkspaceId, "relay.example").isEmpty());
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

// A link to the account's own workspace on `server`, as an app makes it.
AideOptions optionsFor(const QString& server, const QString& token = Token)
{
	AideOptions options;
	options.app.id = "aide_test_app";
	options.server = server;
	options.workspaceId.clear();
	options.relay.clear();
	options.credential = [token] { return token; };
	return options;
}

void aLinkFindsAndWakesTheWorkspaceItself()
{
	// The script has no relay, so the upgrade is refused: what matters here is
	// the order of the requests and that the upgrade carries no credential.
	Platform platform({{Lookup, {200, record("suspended")}}, {Resume, {200, record("provisioning")}}});
	Aide aide(optionsFor(platform.server()));
	QStringList said;
	QObject::connect(&aide, &Aide::connectionChanged, [&said](const AideConnection& connection) { said.append(connection.status); });
	aide.open();
	const auto saying = [&aide] { return aide.connection().status; };
	settle([&] { return platform.m_seen.size() == 3; }, saying);
	CHECK(platform.calls() == QStringList({Lookup, Resume, Frontend}));
	CHECK(platform.m_seen[0].authorization == "Bearer " + Token);
	CHECK(platform.m_seen[1].authorization == "Bearer " + Token);
	CHECK(platform.m_seen[1].body == R"({"desired_state":"running"})");
	// The upgrade names the protocol and carries no credential: that follows
	// in the socket's first frame.
	CHECK(platform.m_seen[2].authorization.isEmpty());
	CHECK(platform.m_seen[2].protocol == "aide.2");
	settle([&] { return !saying().startsWith("Connecting"); }, saying);
	CHECK(said.mid(0, 3) == QStringList({"Finding your cogent...", "Waking your cogent...", "Connecting to your cogent..."}));
	CHECK(aide.connection().socket == AideConnection::Connecting && !aide.connection().error);
	aide.close();
	CHECK(aide.connection().socket == AideConnection::Closed);
}

void aRunningWorkspaceIsNotResumed()
{
	Platform platform({{Lookup, {200, record("ready")}}});
	Aide aide(optionsFor(platform.server()));
	aide.open();
	settle([&] { return platform.m_seen.size() == 2; }, [&aide] { return aide.connection().status; });
	CHECK(platform.calls() == QStringList({Lookup, Frontend}));
}

void aWorkspaceThatIsNamedIsNotLookedUp()
{
	// With a relay and a workspace id, nothing is asked of Softmax: the socket opens on the relay.
	Platform relay({});
	Platform softmax({{Lookup, {200, record("ready")}}});
	AideOptions options = optionsFor(softmax.server());
	options.relay = QStringLiteral("http://127.0.0.1:%1").arg(QUrl(relay.server()).port());
	options.workspaceId = WorkspaceId;
	Aide aide(options);
	aide.open();
	settle([&] { return relay.m_seen.size() == 1; }, [&aide] { return aide.connection().status; });
	CHECK(relay.calls() == QStringList({"GET /v2/workspaces/" + WorkspaceId + "/aide/2/frontend"}));
	CHECK(relay.m_seen[0].authorization.isEmpty() && relay.m_seen[0].protocol == "aide.2");
	CHECK(softmax.m_seen.isEmpty());
}

void aRefusedCredentialIsAskedForAgain()
{
	// Softmax refuses the first credential. The link says so, and the next
	// attempt asks for the credential again: the person may have signed in.
	Platform platform({{Lookup, {401, "{}"}}});
	AideOptions options = optionsFor(platform.server());
	int asked = 0;
	options.credential = [&asked] { return ++asked == 1 ? QStringLiteral("stale-credential") : Token; };
	Aide aide(options);
	aide.open();
	const auto saying = [&aide] { return aide.connection().status; };
	settle([&] { return aide.connection().error.has_value(); }, saying);
	CHECK(aide.connection().error->kind == "unauthorized");
	CHECK(saying() == "Not signed in to Softmax. Run `softmax login`.");
	settle([&] { return platform.m_seen.size() == 2; }, saying);
	CHECK(platform.m_seen[0].authorization == "Bearer stale-credential");
	CHECK(platform.m_seen[1].authorization == "Bearer " + Token && asked == 2);
	aide.close();

	// Without a credential nothing is asked of Softmax at all.
	Platform silent({{Lookup, {200, record("ready")}}});
	Aide unsignedAide(optionsFor(silent.server(), QString()));
	unsignedAide.open();
	idle(300);
	CHECK(unsignedAide.connection().error && unsignedAide.connection().error->kind == "unauthorized");
	CHECK(silent.m_seen.isEmpty());
}

void anAccountWithoutACogentIsTold()
{
	Platform platform({{Lookup, {200, "null"}}});
	Aide aide(optionsFor(platform.server()));
	aide.open();
	settle([&] { return aide.connection().status.contains("no cogent yet"); }, [&aide] { return aide.connection().status; });
	CHECK(aide.connection().error->kind == "workspace_missing");
}

void aCredentialThatCouldNotBeAHeaderIsNotSent()
{
	Platform platform({{Lookup, {200, record("ready")}}});
	Aide aide(optionsFor(platform.server(), QStringLiteral("x\r\nHost: elsewhere")));
	aide.open();
	idle(300);
	CHECK(aide.connection().error->kind == "unauthorized" && platform.m_seen.isEmpty());
}

void optionsThatCannotConnectAreRefused()
{
	AideOptions nameless = optionsFor("http://127.0.0.1:1/api");
	nameless.app.id.clear();
	AideOptions wordy = optionsFor("http://127.0.0.1:1/api");
	wordy.guide = QString(33 * 1024, QLatin1Char('x'));
	for (const AideOptions& options : {nameless, wordy, optionsFor("softmax.com/api")})
	{
		Aide aide(options);
		aide.open();
		CHECK(aide.connection().socket == AideConnection::Closed);
		CHECK(aide.connection().error && aide.connection().error->kind == "invalid");
		CHECK(aide.connection().status == aide.connection().error->message);
	}
}

void aRegistrationNeedsNamesAndParts()
{
	Aide aide(optionsFor("http://127.0.0.1:1/api"));
	const auto nothing = [](const QJsonValue&) { return AideResult(); };
	CHECK(aide.addActuator({"set_volume", "Sets the volume.", {}, {}, nothing}));
	CHECK(!aide.addActuator({"set_volume", "Sets it again.", {}, {}, nothing}));
	CHECK(!aide.addActuator({"Set-Volume", "Not a name.", {}, {}, nothing}));
	CHECK(!aide.addActuator({"mute", "Does nothing at all.", {}, {}, {}}));
	CHECK(aide.addSensor({"volume", "The volume.", AideSubscribe::state(100, [] { return QJsonValue(1); }), {}, {}}));
	CHECK(!aide.addSensor({"volume", "The volume again.", AideSubscribe::events(100), {}, {}}));
	CHECK(!aide.addSensor({"nothing", "Neither pushed nor pulled.", {}, {}, {}}));
	CHECK(!aide.addSensor({"unread", "A state nobody reads.", AideSubscribe::state(100, {}), {}, {}}));
	CHECK(aide.removeSensor("volume") && !aide.removeSensor("volume"));
	CHECK(aide.removeActuator("set_volume") && !aide.removeActuator("set_volume"));
	// Without a connection these do nothing, and a message waits for one.
	aide.sensorChanged("volume");
	aide.sensorEvent("volume", 1);
	const QString id = aide.chat()->send("Hello");
	CHECK(aide.chat()->pending().size() == 1 && aide.chat()->pending().at(0).id == id);
	aide.chat()->discard(id);
	CHECK(aide.chat()->pending().isEmpty());
}

} // namespace

int main(int argc, char** argv)
{
	QCoreApplication application(argc, argv);
	savedCredentials();
	readingAWorkspace();
	aLinkFindsAndWakesTheWorkspaceItself();
	aRunningWorkspaceIsNotResumed();
	aWorkspaceThatIsNamedIsNotLookedUp();
	aRefusedCredentialIsAskedForAgain();
	anAccountWithoutACogentIsTold();
	aCredentialThatCouldNotBeAHeaderIsNotSent();
	optionsThatCannotConnectAreRefused();
	aRegistrationNeedsNamesAndParts();
	std::puts("PASS workspaces: saved credential, lookup, resume, a named workspace on a relay, refused credential, no cogent, options, registration");
	return 0;
}
