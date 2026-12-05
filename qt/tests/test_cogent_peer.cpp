// The client against the test peer every AIDE 2 client's test uses
// (`tests/system/cogent-peer.mjs`): the relay and the cogent in one Node
// process. The peer runs its default script against the conventional test
// app in test_app.h, and this test asserts on the report it prints.
//
// Needs Node 24 and `npm ci` at the repository root. It touches no network
// beyond the loopback.

#include <QDir>
#include <QJsonArray>
#include <QProcess>

#include "softmax_aide/Aide.h"
#include "test_app.h"
#include "testing.h"

using namespace softmax::aide;

namespace {

QProcess* peer = nullptr;

// The peer's next line of output, within `seconds`.
QJsonObject line(int seconds)
{
	QElapsedTimer waited;
	waited.start();
	while (!peer->canReadLine() && peer->state() != QProcess::NotRunning && waited.elapsed() < seconds * 1000)
	{
		QCoreApplication::processEvents(QEventLoop::AllEvents | QEventLoop::WaitForMoreEvents, 5);
	}
	const QByteArray text = peer->readLine();
	const QJsonDocument document = QJsonDocument::fromJson(text);
	if (!document.isObject())
	{
		std::fprintf(stderr, "The test peer printed no line within %d seconds, or exited:\n%s%s%s\n", seconds,
			text.constData(), peer->readAll().constData(), peer->readAllStandardError().constData());
		std::exit(1);
	}
	return document.object();
}

} // namespace

int main(int argc, char** argv)
{
	QCoreApplication application(argc, argv);
	const QDir root(QStringLiteral(SDK_ROOT));
	if (!root.exists("node_modules/ws"))
	{
		std::fprintf(stderr, "The test peer needs its packages: run `npm ci` in %s\n", qPrintable(root.absolutePath()));
		return 1;
	}
	QProcess process;
	peer = &process;
	process.start("node", {root.filePath("tests/system/cogent-peer.mjs")});
	CHECK(process.waitForStarted());
	const int port = line(30).value("port").toInt();
	CHECK(port > 0);

	Aide aide(testAppOptions(QStringLiteral("http://127.0.0.1:%1").arg(port)));
	registerTestApp(aide);
	QList<AideConnection> connections;
	QList<AideError> errors;
	QObject::connect(&aide, &Aide::connectionChanged, [&connections](const AideConnection& connection) { connections.append(connection); });
	QObject::connect(&aide, &Aide::errorOccurred, [&errors](const AideError& error) { errors.append(error); });
	CHECK(aide.connection().socket == AideConnection::Closed);
	aide.open();
	CHECK(aide.connection().socket == AideConnection::Connecting);

	// The script ends by itself; its report follows when the peer's input does.
	const QJsonObject done = line(150);
	CHECK(done.value("done").toBool());
	// What the app holds of the chat, before the link lets go of it.
	QJsonArray seen;
	for (const AideMessage& message : aide.chat()->messages())
	{
		seen.append(QJsonObject{{"seq", message.seq}, {"role", message.role}, {"text", message.text}, {"asks", message.asks}});
	}
	const AideConnection last = aide.connection();
	aide.close();
	process.closeWriteChannel();
	const QJsonObject report = line(30);
	CHECK(process.waitForFinished());

	int failed = 0;
	const QJsonArray steps = report.value("steps").toArray();
	for (const QJsonValue each : steps)
	{
		const QJsonObject step = each.toObject();
		if (step.value("ok").toBool())
		{
			// What the step measured, for whoever reads the log.
			std::printf("ok %s %s\n", qPrintable(step.value("name").toString()),
				QJsonDocument(step.value("detail").toObject()).toJson(QJsonDocument::Compact).constData());
			continue;
		}
		++failed;
		std::fprintf(stderr, "FAILED %s: %s\n", qPrintable(step.value("name").toString()), qPrintable(step.value("error").toString()));
	}
	CHECK(failed == 0);
	CHECK(steps.size() == 29 && report.value("ok").toBool() && done.value("ok").toBool() && process.exitCode() == 0);

	// The app's own list of the chat is the cogent's.
	QJsonArray thread;
	for (const QJsonValue each : report.value("thread").toObject().value("messages").toArray())
	{
		const QJsonObject message = each.toObject();
		thread.append(QJsonObject{{"seq", message.value("seq")}, {"role", message.value("role")},
			{"text", message.value("text")}, {"asks", message.value("asks").toBool()}});
	}
	CHECK(thread.size() >= 8 && seen == thread);
	CHECK(aide.chat()->pending().isEmpty());
	CHECK(aide.chat()->thread() == "thread_test");

	// One refused credential, one refused handshake, one connection lost with an answer: four upgrades, three accepted.
	CHECK(report.value("handshakes").toInt() == 4 && report.value("refusedHandshakes").toInt() == 1);
	const QJsonArray sockets = report.value("connections").toArray();
	CHECK(sockets.size() == 3);
	for (const QJsonValue socket : sockets)
	{
		// The relay's own path under the address given, and nothing of the credential in it.
		CHECK(socket.toObject().value("path").toString() == "/v2/workspaces/ws_test/aide/2/frontend");
	}
	CHECK(sockets.at(0).toObject().value("token").toString() == "wrong-credential");
	CHECK(sockets.at(2).toObject().value("token").toString() == "test-credential");
	// Each of the three sends was taken once.
	CHECK(report.value("effects").toInt() == 3);

	// What the host was shown: the refused credential, the starting workspace, and a ready link at the end.
	const auto shown = [&connections](const std::function<bool(const AideConnection&)>& test) {
		return std::any_of(connections.cbegin(), connections.cend(), test);
	};
	CHECK(shown([](const AideConnection& each) { return each.error && each.error->kind == "unauthorized"; }));
	CHECK(shown([](const AideConnection& each) { return each.socket == AideConnection::Bound && each.workspace == "starting"; }));
	CHECK(last.socket == AideConnection::Bound && last.present && last.ready && !last.error && last.workspace.isEmpty());
	CHECK(last.status == "Connected to your cogent.");
	CHECK(aide.connection().socket == AideConnection::Closed && !aide.connection().ready);
	// The script made nothing too large to push, and no sensor's read failed.
	CHECK(errors.isEmpty());

	std::puts("PASS cogent peer: all 29 steps of the default script, and the chat as the cogent has it");
	return 0;
}
