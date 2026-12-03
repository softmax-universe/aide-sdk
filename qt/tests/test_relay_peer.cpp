// The client against the scripted relay the TypeScript, Rust and Nim
// clients' tests use (`tests/system/relay-peer.mjs`). The peer fetches the
// contract softmax.com publishes when it starts, validates every frame it is
// sent against it and exits on one outside it.
//
// Needs Node 24, `npm ci` at the repository root, and the network (or
// AIDE_CONTRACT naming a contract file).

#include <QDir>
#include <QJsonArray>
#include <QProcess>
#include <QQueue>

#include "softmax_aide/AideLink.h"
#include "testing.h"

using namespace softmax::aide;

namespace {

const QString Token = QStringLiteral("test-credential");
const QString WorkspaceId = QStringLiteral("58bda2da-38b3-4d5e-9f3a-0c1d2e3f4a5b");
const QString Session = QStringLiteral("example-session");

enum Kind { Bound, Lost, Result, Refusal, Notification, Request };

struct Event
{
	Kind kind;
	QString id, name;
	QJsonValue data;
	AideError error;
};

QQueue<Event> events;
AideLink* link = nullptr;
QProcess* peer = nullptr;

// The relay's next line. It prints its reason and exits on a frame outside
// the contract or the script.
QJsonObject line()
{
	settle([] { return peer->canReadLine() || peer->state() == QProcess::NotRunning; });
	const QByteArray text = peer->readLine();
	const QJsonDocument document = QJsonDocument::fromJson(text);
	if (!document.isObject())
	{
		std::fprintf(stderr, "The scripted relay exited:\n%s%s\n", text.constData(), peer->readAll().constData());
		std::exit(1);
	}
	return document.object();
}

Event next()
{
	settle([] { return !events.isEmpty() || peer->state() == QProcess::NotRunning; }, [] { return link->status(); });
	if (events.isEmpty())
	{
		std::fprintf(stderr, "The scripted relay exited:\n%s\n", peer->readAll().constData());
		std::exit(1);
	}
	return events.dequeue();
}

Event expect(Kind kind, const QString& name = {})
{
	const Event event = next();
	if (event.kind != kind || (!name.isEmpty() && event.name != name))
	{
		std::fprintf(stderr, "expected %d %s, got %d %s %s %s\n", kind, qPrintable(name), event.kind,
			qPrintable(event.name), qPrintable(event.error.kind), qPrintable(event.error.message));
		std::exit(1);
	}
	return event;
}

// The result of the call `id`.
QJsonObject answer(const QString& id)
{
	const Event event = expect(Result);
	CHECK(event.id == id);
	return event.data.toObject();
}

// A fresh binding: the backend is announced, and the relay asks for a
// browser snapshot, which this client does not offer.
void binds()
{
	expect(Bound);
	CHECK(expect(Notification, "aide.presence").data.toObject() == json(R"({"present":true})"));
	link->refuse(expect(Request, "browser.snapshot").id, "unsupported", "This client doesn't support browser.snapshot.");
}

} // namespace

int main(int argc, char** argv)
{
	QCoreApplication application(argc, argv);
	const QDir root(QStringLiteral(SDK_ROOT));
	if (!root.exists("node_modules/ws"))
	{
		std::fprintf(stderr, "The scripted relay needs its packages: run `npm ci` in %s\n", qPrintable(root.absolutePath()));
		return 1;
	}
	// This client sends no request header, so the relay must take its
	// credential from its first frame, as the platform does.
	QProcessEnvironment environment = QProcessEnvironment::systemEnvironment();
	environment.insert("RELAY_PEER_REQUIRES_AUTH", "1");
	// This test answers pulls, so the relay asks them.
	environment.insert("RELAY_PEER_PULLS", "1");
	QProcess process;
	peer = &process;
	process.setProcessEnvironment(environment);
	process.setProcessChannelMode(QProcess::MergedChannels);
	process.start("node", {root.filePath("tests/system/relay-peer.mjs")});
	CHECK(process.waitForStarted());
	const QJsonObject started = line();
	const int port = started.value("port").toInt();
	// The peer asks pulls once the contract it fetched defines them.
	const bool pulls = started.value("pulls").toBool();
	const AideScope scope{"example-coworld", "example-league"};

	// The relay refuses the first handshake. The link tries again by itself.
	AideLink theLink(Token, QStringLiteral("http://127.0.0.1:%1/api").arg(port), WorkspaceId);
	link = &theLink;
	QObject::connect(link, &AideLink::bound, [] { events.enqueue({Bound, {}, {}, {}, {}}); });
	QObject::connect(link, &AideLink::lost, [](const QString&) { events.enqueue({Lost, {}, {}, {}, {}}); });
	QObject::connect(link, &AideLink::answered, [](const QString& id, const QString& name, const QJsonValue& result) {
		events.enqueue({Result, id, name, result, {}});
	});
	QObject::connect(link, &AideLink::refused, [](const QString& id, const QString& name, const AideError& error) {
		events.enqueue({Refusal, id, name, {}, error});
	});
	QObject::connect(link, &AideLink::notified, [](const QString& name, const QJsonObject& params) {
		events.enqueue({Notification, {}, name, params, {}});
	});
	QObject::connect(link, &AideLink::requested, [](const QString& id, const QString& name, const QJsonObject& params) {
		events.enqueue({Request, id, name, params, {}});
	});
	CHECK(!link->isBound());
	link->open();
	binds();
	CHECK(link->isBound() && link->status() == "Connected to your cogent.");

	// The relay commits the send and closes before answering: the outcome is
	// unknown, and the link says the connection ended, then binds another.
	const QString sendId = AideLink::newRequestId();
	int callbacks = 0;
	CHECK(link->chatSend(Session, "Hello", {}, [&callbacks](const QJsonValue&, const AideError* error) {
		CHECK(error != nullptr && error->kind == "closed");
		++callbacks;
	}, sendId) == sendId);
	const Event lost = expect(Refusal, "chat.send");
	CHECK(lost.id == sendId && lost.error.kind == "closed" && callbacks == 1);
	expect(Lost);
	CHECK(!link->isBound());

	// On the next binding the relay asks a question and offers a policy.
	binds();
	const Event question = expect(Request, "clarification.request");
	CHECK(question.data.toObject() == QJsonObject({{"prompt", "Which league?"}, {"scope", scope.toJson()}}));
	link->reply(question.id, json(R"({"accepted":true})"));
	const Event policy = expect(Request, "policy.create");
	CHECK(policy.data.toObject().value("name").toString() == "collector");
	link->refuse(policy.id, "forbidden", "Declined");
	// This client holds no policies: it has none to update or to list. A policy
	// it could not use at all is rejected with the reason.
	const Event update = expect(Request, "policy.update");
	CHECK(update.data.toObject().value("blob").toObject().value("text").toString() == "pass again");
	link->reject(update.id, "line 1: PASS is not a statement");
	const Event listing = expect(Request, "policy.list");
	CHECK(listing.data.toObject() == QJsonObject({{"scope", scope.toJson()}}));
	link->reply(listing.id, json(R"({"items":[]})"));
	// A pull asks for a reading of this frontend's own state, and the reading
	// is the reply. One that is over the relay's message limit is refused as
	// too large, and the connection stays: the relay would close it on the frame.
	const QJsonObject rows = json(R"({"sensor":"panel","value":{"rows":["team-7","team-2","team-9"]}})");
	if (pulls)
	{
		const Event pull = expect(Request, "surface.pull");
		CHECK(pull.data.toObject() == QJsonObject({{"scope", scope.toJson()},
			{"data", json(R"({"sensor":"panel","args":{"rows":[1,3]}})")}}));
		CHECK(link->reply(pull.id, {{"data", rows}}));
		const Event pullAll = expect(Request, "surface.pull");
		CHECK(pullAll.data.toObject().value("data").toObject() == json(R"({"sensor":"panel","args":{}})"));
		CHECK(!link->reply(pullAll.id, {{"data", QJsonObject{{"sensor", "panel"},
			{"value", QString(1024 * 1024, QLatin1Char('x'))}}}}));
	}

	// The same id again recovers the receipt of the send whose answer was lost.
	link->chatSend(Session, "Hello", {}, {}, sendId);
	CHECK(answer(sendId) == QJsonObject({{"accepted", true}, {"session_id", Session}, {"request_id", sendId}}));
	// The cogent's reply follows as notifications.
	const QJsonObject said = expect(Notification, "chat.message").data.toObject();
	CHECK(said.value("request_id").toString() == sendId);
	CHECK(said.value("message").toObject() == json(R"({"role":"assistant","content":"Hello back."})"));
	CHECK(expect(Notification, "chat.finished").data.toObject()
		== QJsonObject({{"session_id", Session}, {"request_id", sendId}, {"status", "completed"}}));
	CHECK(answer(link->clarificationResponse(question.id, "The autumn league.",
		question.data.toObject().value("scope").toObject())) == json(R"({"applied":true})"));
	CHECK(answer(link->registerClientGuide("What this client is.")) == json(R"({"data":{"registered":true}})"));

	// A starting workspace refuses with how long to wait. The backend's return
	// releases the wait, and the same id is answered.
	const QString eventId = AideLink::newRequestId();
	const QJsonObject opened = json(R"({"kind":"panel.opened"})");
	link->surfaceEvent(scope, opened, {}, eventId);
	const Event starting = expect(Refusal, "surface.event");
	CHECK(starting.error.kind == "starting" && starting.error.retryAfterMs == 2000);
	CHECK(expect(Notification, "aide.presence").data.toObject() == json(R"({"present":false})"));
	CHECK(expect(Notification, "aide.presence").data.toObject() == json(R"({"present":true})"));
	link->surfaceEvent(scope, opened, {}, eventId);
	CHECK(answer(eventId) == json(R"({"data":{"seen":"panel.opened"}})"));
	CHECK(answer(link->surfaceEvent(scope, json(R"({"kind":"panel.closed"})")))
		== json(R"({"data":{"seen":"panel.closed"}})"));

	// Records from a newer relay keep the fields this client doesn't know.
	for (const QString resource : {QStringLiteral("tasks"), QStringLiteral("goals")})
	{
		const QJsonObject page = answer(link->stateList(resource, scope));
		CHECK(page.value("resource").toString() == resource);
		const QJsonObject item = page.value("items").toArray().at(0).toObject();
		CHECK(item.value("future_data").toObject() == json(R"({"notes":["unchanged"]})"));
		const QJsonObject changed = expect(Notification, "state.changed").data.toObject();
		CHECK(changed.value("change").toString() == "upsert" && changed.value("item").toObject() == item);
	}

	// The remaining requests, each validated by the relay as it arrives.
	const QJsonObject session = answer(link->sessionOpen(AideLink::newRequestId(), scope, "native-test", "native"))
		.value("session").toObject();
	CHECK(session.value("id").toString() == Session && session.value("scope").toObject() == scope.toJson());
	CHECK(answer(link->stateGet("sessions", Session)).value("item").toObject() == session);
	// The newest page comes newest first; reading forward, oldest first.
	const QJsonArray newest = answer(link->chatHistory(Session, 50)).value("items").toArray();
	CHECK(newest.size() == 2 && newest.at(0).toObject() == said);
	CHECK(newest.at(1).toObject().value("message").toObject().value("role").toString() == "user");
	CHECK(answer(link->chatHistory(Session, 50, 1)).value("items").toArray() == QJsonArray({said}));
	CHECK(answer(link->chatHistory(Session, 50, 2)).value("items").toArray().isEmpty());
	const QJsonObject progress = answer(link->chatEvents(Session, sendId));
	CHECK(progress.value("done").toBool() && progress.value("next").toObject() == json(R"({"attempt":0,"seq":0})"));
	CHECK(answer(link->taskCancel("urgent")) == json(R"({"requested":true})"));
	const QString pendingId = AideLink::newRequestId();
	for (const bool allow : {true, false})
	{
		CHECK(answer(link->approve(Session, pendingId, allow)) == json(R"({"applied":true})"));
	}

	// A refusal keeps its kind.
	link->chatCancel(Session, sendId);
	CHECK(expect(Refusal, "chat.cancel").error.kind == "paused");

	// A frame over the binding's limit is refused here: the relay would close
	// the connection on it. The connection is still good afterwards.
	link->chatSend(Session, QString(1024 * 1024, QLatin1Char('x')));
	CHECK(expect(Refusal, "chat.send").error.kind == "too_large");
	CHECK(answer(link->taskCancel("urgent")) == json(R"({"requested":true})"));

	// A closed link makes no more calls and reports nothing more.
	link->close();
	idle(100);
	CHECK(events.isEmpty() && !link->isBound());

	process.closeWriteChannel();
	const QJsonObject report = line();
	CHECK(process.waitForFinished() && process.exitCode() == 0);
	CHECK(report.value("handshakes").toInt() == 3);
	CHECK(report.value("bindings").toInt() == 2);
	CHECK(report.value("effects").toInt() == 1); // One send, committed once.
	const QJsonArray requests = report.value("requests").toArray();
	CHECK(requests.size() == 2 && requests.at(0) == requests.at(1)); // The repeat is the same request.
	CHECK(report.value("wakeAttempts").toArray().at(0) == report.value("wakeAttempts").toArray().at(1));
	QJsonObject asked = json(R"({"snapshot":true,"question":true,"policy":true,"policyUpdate":true,"policyList":true})");
	if (pulls)
	{
		asked.insert("pull", true);
		asked.insert("pullAll", true);
		const QJsonObject pullAnswers = report.value("pullAnswers").toObject();
		CHECK(pullAnswers.value("pull").toObject() == QJsonObject({{"result", QJsonObject{{"data", rows}}}}));
		const QJsonObject tooLarge = pullAnswers.value("pullAll").toObject().value("error").toObject();
		CHECK(tooLarge.value("code").toInt() == -32000 && tooLarge.value("data").toObject() == json(R"({"code":"too_large"})"));
	}
	CHECK(report.value("answered").toObject() == asked);
	CHECK(report.value("policyAnswers").toObject() == json(R"({
		"policy.create": {"error": {"code": -32000, "message": "Declined", "data": {"code": "forbidden"}}},
		"policy.update": {"error": {"code": -32602, "message": "line 1: PASS is not a statement"}},
		"policy.list": {"result": {"items": []}}})"));
	for (const QJsonValue connection : report.value("connections").toArray())
	{
		CHECK(connection.toObject().value("path").toString()
			== "/api/observatory/v2/workspaces/" + WorkspaceId + "/aide/1.0.0/frontend");
		CHECK(connection.toObject().value("authorization").toString() == "Bearer " + Token);
		CHECK(connection.toObject().value("credential").toString() == "message");
	}
	if (!pulls)
	{
		std::puts("NOT COVERED: the AIDE contract the relay fetched has no surface.pull, so no pull was asked. "
			"Name one that has it with AIDE_CONTRACT.");
	}
	std::printf("PASS relay peer: bind, refused handshake, lost answer, requests of the frontend, %sstarting workspace, every helper\n",
		pulls ? "pulls, " : "");
	return 0;
}
