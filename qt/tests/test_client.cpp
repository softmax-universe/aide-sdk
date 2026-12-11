// What the peer's default script does not reach, with the same peer driven
// call by call (peer-driver.mjs): a registration that changes, a workspace
// that sleeps or is gone, a message sent again or discarded, a pull answered
// later, what an actuator throws, events nobody watches, and what is too
// large for a frame.
//
// Needs Node 24 and `npm ci` at the repository root. It touches no network
// beyond the loopback.

#include <QDir>
#include <QHash>
#include <QJsonArray>
#include <QProcess>
#include <stdexcept>

#include "softmax_aide/Aide.h"
#include "testing.h"

using namespace softmax::aide;

namespace {

// The peer, as the cogent's side of the test.
class Peer : public QObject
{
public:
	Peer()
	{
		const QDir root(QStringLiteral(SDK_ROOT));
		if (!root.exists("node_modules/ws"))
		{
			std::fprintf(stderr, "The test peer needs its packages: run `npm ci` in %s\n", qPrintable(root.absolutePath()));
			std::exit(1);
		}
		connect(&m_process, &QProcess::readyReadStandardOutput, this, [this] {
			while (m_process.canReadLine())
			{
				const QJsonObject line = QJsonDocument::fromJson(m_process.readLine()).object();
				if (line.contains("port")) { m_port = line.value("port").toInt(); }
				else { m_answers.insert(line.value("id").toString(), line); }
			}
		});
		m_process.start("node", {root.filePath("qt/tests/peer-driver.mjs"), R"({"token":"test-credential","timeoutMs":4000})"});
		CHECK(m_process.waitForStarted());
		settle([this] { return m_port > 0; }, [this] { return QString::fromUtf8(m_process.readAllStandardError()); });
	}

	~Peer() override
	{
		m_process.closeWriteChannel();
		m_process.waitForFinished();
	}

	QString relay() const { return QStringLiteral("http://127.0.0.1:%1").arg(m_port); }

	// Starts a call of the peer and returns at once; `take` has its result.
	QString post(const QString& call, const QJsonArray& args = {})
	{
		const QString id = QString::number(++m_calls);
		m_process.write(QJsonDocument(QJsonObject{{"id", id}, {"call", call}, {"args", args}}).toJson(QJsonDocument::Compact) + "\n");
		return id;
	}
	QJsonValue take(const QString& id)
	{
		settle([this, &id] { return m_answers.contains(id); });
		const QJsonObject answer = m_answers.take(id);
		if (answer.contains("error"))
		{
			std::fprintf(stderr, "The peer: %s\n", qPrintable(answer.value("error").toString()));
			std::exit(1);
		}
		return answer.value("result");
	}
	QJsonValue call(const QString& name, const QJsonArray& args = {}) { return take(post(name, args)); }

	// Every frame of this method the app has sent, oldest first.
	QList<QJsonObject> sent(const QString& method)
	{
		QList<QJsonObject> frames;
		for (const QJsonValue entry : call("received").toArray())
		{
			const QJsonObject frame = entry.toObject().value("frame").toObject();
			if (frame.value("method").toString() == method) { frames.append(frame); }
		}
		return frames;
	}

private:
	QProcess m_process;
	int m_port = 0, m_calls = 0;
	QHash<QString, QJsonObject> m_answers;
};

QString kindOf(const QJsonValue& answer)
{
	return answer.toObject().value("error").toObject().value("data").toObject().value("code").toString();
}

QStringList names(const QJsonValue& listed)
{
	QStringList result;
	for (const QJsonValue each : listed.toArray()) { result.append(each.toObject().value("name").toString()); }
	return result;
}

} // namespace

int main(int argc, char** argv)
{
	QCoreApplication application(argc, argv);
	Peer peer;

	AideOptions options;
	options.app = {"aide_test_client", "AIDE client test", {}, "test"};
	options.relay = peer.relay();
	options.workspaceId = "ws_test";
	options.credential = [] { return QStringLiteral("test-credential"); };
	Aide aide(options);
	AideChat* chat = aide.chat();
	QList<AideError> errors;
	QObject::connect(&aide, &Aide::errorOccurred, [&errors](const AideError& error) { errors.append(error); });
	QList<std::optional<Episode>> episodeEvents;
	QObject::connect(&aide, &Aide::episodeChanged, [&episodeEvents](const std::optional<Episode>& episode) {
		episodeEvents.append(episode);
	});
	const auto status = [&aide] { return aide.connection().status; };
	const auto ready = [&aide] { return aide.connection().ready; };

	int count = 0;
	AideReply later;
	CHECK(aide.addSensor({"counter", "A number.", AideSubscribe::state(50, [&count] { return QJsonObject{{"count", count}}; }), {}, {}}));
	CHECK(aide.addSensor({"clicks", "Clicks.", AideSubscribe::events(50), {}, {}}));
	CHECK(aide.addSensor({"slow", "A reading that takes a while.", {},
		AidePull{{}, [&later](const QJsonValue&, AideReply reply) { later = std::move(reply); }}, {}}));
	CHECK(aide.addActuator({"quiet", "Says nothing.", {}, {}, [](const QJsonValue&) { return AideResult(); }}));
	CHECK(aide.addActuator({"throws", "Throws.", {}, {}, [](const QJsonValue&) -> AideResult { throw std::runtime_error("It broke."); }}));
	CHECK(aide.addActuator({"odd", "Refuses with a kind of its own.", {}, {},
		[](const QJsonValue&) { return AideResult::refused("on_fire", "The app is on fire."); }}));
	aide.open();
	settle(ready, status);

	// A registration that changes is sent again by itself: several changes in one turn make one `hello`.
	CHECK(peer.sent("hello").size() == 1);
	CHECK(aide.addSensor({"extra", "Comes later.", AideSubscribe::state(50, [] { return QJsonObject{{"here", true}}; }), {}, {}}));
	CHECK(aide.addActuator({"more", "Comes later too.", {}, {}, [](const QJsonValue& args) { return AideResult(args); }}));
	CHECK(!aide.addSensor({"extra", "Taken.", AideSubscribe::events(50), {}, {}}));
	settle([&peer] { return peer.sent("hello").size() == 2; }, status);
	idle(200);
	QList<QJsonObject> hellos = peer.sent("hello");
	CHECK(hellos.size() == 2);
	CHECK(names(hellos.last().value("params").toObject().value("sensors")) == (QStringList{"counter", "clicks", "slow", "extra"}));
	CHECK(names(hellos.last().value("params").toObject().value("actuators")) == (QStringList{"quiet", "throws", "odd", "more"}));
	settle(ready, status);

	// The subscriptions of the sensors still registered are kept; a removed sensor's ends with it.
	CHECK(peer.call("subscribe", {"counter"}).toObject().value("result").toObject().value("interval_ms").toInt() == 50);
	CHECK(peer.call("subscribe", {"extra"}).toObject().contains("result"));
	settle([&peer] { return peer.call("senses", {"extra"}).toArray().size() == 1; }, status);
	CHECK(aide.removeSensor("extra"));
	CHECK(!aide.removeSensor("extra"));
	CHECK(aide.removeActuator("more"));
	settle([&peer] { return peer.sent("hello").size() == 3; }, status);
	CHECK(!names(peer.sent("hello").last().value("params").toObject().value("sensors")).contains("extra"));
	CHECK(kindOf(peer.call("subscribe", {"extra"})) == "not_found");
	CHECK(kindOf(peer.call("act", {"more", QJsonObject()})) == "not_found");
	count = 1;
	aide.sensorChanged("counter");
	settle([&peer] { return peer.call("senses", {"counter"}).toArray().size() == 2; }, status);
	const QJsonObject second = peer.call("senses", {"counter"}).toArray().last().toObject().value("frame").toObject().value("params").toObject();
	CHECK(second.value("seq").toInt() == 2 && second.value("value").toObject().value("count").toInt() == 1);

	// An event nobody watches is not kept for whoever subscribes later.
	aide.sensorEvent("clicks", QJsonObject{{"n", 1}});
	CHECK(peer.call("subscribe", {"clicks"}).toObject().contains("result"));
	idle(250);
	CHECK(peer.call("senses", {"clicks"}).toArray().isEmpty());
	aide.sensorEvent("clicks", QJsonObject{{"n", 2}});
	settle([&peer] { return peer.call("senses", {"clicks"}).toArray().size() == 1; }, status);
	const QJsonObject clicked = peer.call("senses", {"clicks"}).toArray().first().toObject().value("frame").toObject().value("params").toObject();
	CHECK(clicked.value("seq").toInt() == 1 && clicked.value("dropped").toInt() == 0);
	CHECK(clicked.value("events").toArray() == (QJsonArray{QJsonObject{{"n", 2}}}));

	// A pull is answered when the reading is ready, and once.
	const QString pulled = peer.post("pull", {"slow", QJsonObject{{"bars", 2}}});
	settle([&later] { return static_cast<bool>(later); }, status);
	idle(150);
	later(QJsonObject{{"ready", true}});
	later(AideResult::refused("failed", "A second answer."));
	CHECK(peer.take(pulled).toObject().value("result").toObject() == (QJsonObject{{"value", QJsonObject{{"ready", true}}}}));
	CHECK(peer.call("act", {"quiet", QJsonObject()}).toObject().value("result").toObject().isEmpty());

	// What an actuator throws is its failure, and so is a refusal of a kind the protocol does not have.
	const QJsonObject thrown = peer.call("act", {"throws", QJsonObject()}).toObject();
	CHECK(kindOf(thrown) == "failed" && thrown.value("error").toObject().value("message").toString().contains("It broke."));
	const QJsonObject odd = peer.call("act", {"odd", QJsonObject()}).toObject();
	CHECK(kindOf(odd) == "failed" && odd.value("error").toObject().value("message").toString() == "The app is on fire.");

	// What is too large for a frame is not sent: a message stays with why, and a reading is reported.
	const QString large(1'100'000, QLatin1Char('x'));
	const QString tooLong = chat->send(large);
	settle([chat] { return chat->pending().size() == 1 && chat->pending().first().error; }, status);
	CHECK(chat->pending().first().error->kind == "too_large" && chat->pending().first().id == tooLong);
	chat->discard(tooLong);
	CHECK(chat->pending().isEmpty());
	CHECK(peer.sent("chat.send").isEmpty());
	CHECK(aide.addSensor({"big", "Too much.", AideSubscribe::state(50, [large] { return QJsonObject{{"text", large}}; }), {}, {}}));
	settle([&peer] { return peer.sent("hello").size() == 4; }, status);
	settle(ready, status);
	CHECK(peer.call("subscribe", {"big"}).toObject().contains("result"));
	settle([&errors] { return !errors.isEmpty(); }, status);
	CHECK(errors.size() == 1 && errors.first().kind == "too_large");
	CHECK(peer.call("senses", {"big"}).toArray().isEmpty());
	CHECK(aide.connection().socket == AideConnection::Bound);

	// A workspace that sleeps takes no message. The message stays, with why, until it is sent again.
	peer.call("setPresent", {false, QJsonObject{{"as", "paused"}}});
	settle([&aide] { return !aide.connection().present && !aide.connection().ready; }, status);
	const QString asleep = chat->send("Are you there?");
	settle([chat] { return chat->pending().size() == 1 && chat->pending().first().error; }, status);
	CHECK(chat->pending().first().error->kind == "paused");
	CHECK(aide.connection().workspace == "paused");
	CHECK(!chat->retry("no-such-message"));
	peer.call("setPresent", {true});
	settle(ready, status);
	CHECK(aide.connection().workspace.isEmpty() && aide.connection().present);
	CHECK(chat->retry(asleep));
	settle([chat] { return chat->pending().isEmpty() && chat->messages().size() == 1; }, status);
	CHECK(chat->messages().first().text == "Are you there?" && chat->messages().first().role == "user");
	CHECK(peer.call("state").toObject().value("effects").toInt() == 1);
	// The cogent came back: it subscribes again, and the count starts over.
	CHECK(peer.call("subscribe", {"counter"}).toObject().contains("result"));
	settle([&peer] { return peer.call("senses", {"counter"}).toArray().size() == 3; }, status);
	CHECK(peer.call("senses", {"counter"}).toArray().last().toObject().value("frame").toObject().value("params").toObject().value("seq").toInt() == 1);

	// A workspace that is gone: the message is discarded.
	peer.call("setPresent", {false, QJsonObject{{"as", "gone"}}});
	settle([&aide] { return !aide.connection().present; }, status);
	const QString lost = chat->send("Hello?");
	settle([chat] { return chat->pending().size() == 1 && chat->pending().first().error; }, status);
	CHECK(chat->pending().first().error->kind == "gone" && aide.connection().workspace == "gone");
	chat->discard(lost);
	CHECK(chat->pending().isEmpty());
	peer.call("setPresent", {true});
	settle(ready, status);
	idle(200);
	CHECK(chat->messages().size() == 1 && peer.call("state").toObject().value("effects").toInt() == 1);

	// Optional hello.result.episode: omitted (0.6.0), with/without otelTraceId, malformed ignored, and cleared on disconnect/reconnect.
	CHECK(!aide.episode().has_value() && !aide.connection().episode.has_value());
	CHECK(episodeEvents.isEmpty());

	const Episode withOtel{QStringLiteral("light-vs-dark"), QStringLiteral("trc_qt_1"),
		QStringLiteral("0123456789abcdef0123456789abcdef")};
	peer.call("setHelloEpisode", {QJsonObject{{"appId", withOtel.appId}, {"traceId", withOtel.traceId},
		{"otelTraceId", *withOtel.otelTraceId}, {"extra", true}}});
	peer.call("replaceCogent");
	settle([&aide, &withOtel] { return aide.episode() == withOtel; }, status);
	CHECK(aide.connection().episode == withOtel);
	CHECK(episodeEvents.size() == 1 && episodeEvents.last() == withOtel);

	// Valid episode without otelTraceId.
	const Episode withoutOtel{QStringLiteral("light-vs-dark"), QStringLiteral("trc_qt_2"), std::nullopt};
	peer.call("setHelloEpisode", {QJsonObject{{"appId", withoutOtel.appId}, {"traceId", withoutOtel.traceId}}});
	peer.call("replaceCogent");
	settle([&aide, &withoutOtel] { return aide.episode() == withoutOtel; }, status);
	CHECK(aide.connection().episode == withoutOtel && !aide.episode()->otelTraceId.has_value());

	// Valid episode with null otelTraceId and non-White_Space U+FEFF.
	const Episode nullOtel{QStringLiteral("light") + QChar(0xfeff) + QStringLiteral("dark"),
		QStringLiteral("trc_qt_3"), std::nullopt};
	peer.call("setHelloEpisode", {QJsonObject{{"appId", nullOtel.appId}, {"traceId", nullOtel.traceId}, {"otelTraceId", QJsonValue::Null}}});
	peer.call("replaceCogent");
	settle([&aide, &nullOtel] { return aide.episode() == nullOtel; }, status);
	CHECK(!aide.episode()->otelTraceId.has_value());

	// Malformed episodes are ignored without breaking hello.
	const QList<QJsonValue> malformedEpisodes{
		QJsonValue(QStringLiteral("string")),
		QJsonValue::Null,
		QJsonObject{{"appId", ""}, {"traceId", "trc_bad"}},
		QJsonObject{{"appId", " light-vs-dark"}, {"traceId", "trc_bad"}},
		QJsonObject{{"appId", "light vs dark"}, {"traceId", "trc_bad"}},
		QJsonObject{{"appId", QStringLiteral("light-vs-dark\n")}, {"traceId", "trc_bad"}},
		QJsonObject{{"appId", QStringLiteral("light-vs-dark") + QChar(0x007f)}, {"traceId", "trc_bad"}},
		QJsonObject{{"appId", QStringLiteral("light") + QChar(0x00a0) + QStringLiteral("dark")}, {"traceId", "trc_bad"}},
		QJsonObject{{"appId", "light-vs-dark"}, {"traceId", "   "}},
		QJsonObject{{"appId", "light-vs-dark"}, {"traceId", "trc_bad "}},
		QJsonObject{{"appId", "light-vs-dark"}, {"traceId", "trc bad"}},
		QJsonObject{{"appId", "light-vs-dark"}, {"traceId", QStringLiteral("trc\tbad")}},
		QJsonObject{{"appId", "light-vs-dark"}, {"traceId", "trc_bad"}, {"otelTraceId", "00000000000000000000000000000000"}},
		QJsonObject{{"appId", "light-vs-dark"}, {"traceId", "trc_bad"}, {"otelTraceId", "0123456789ABCDEF0123456789ABCDEF"}},
		QJsonObject{{"appId", "light-vs-dark"}, {"traceId", "trc_bad"}, {"otelTraceId", "short"}},
		QJsonObject{{"appId", "light-vs-dark"}, {"traceId", "trc_bad"}, {"otelTraceId", 123}},
	};
	for (const QJsonValue& bad : malformedEpisodes)
	{
		const int hellosBefore = peer.sent("hello").size();
		peer.call("setHelloEpisode", {bad});
		peer.call("replaceCogent");
		settle([&peer, hellosBefore] { return peer.sent("hello").size() > hellosBefore; }, status);
		settle([&aide] { return aide.connection().ready && !aide.episode().has_value(); }, status);
		CHECK(!aide.connection().episode.has_value());
	}

	// Restored episode is cleared on presence loss and on disconnect/reconnect without episode.
	peer.call("setHelloEpisode", {QJsonObject{{"appId", withOtel.appId}, {"traceId", withOtel.traceId},
		{"otelTraceId", *withOtel.otelTraceId}}});
	peer.call("replaceCogent");
	settle([&aide, &withOtel] { return aide.episode() == withOtel; }, status);
	peer.call("setPresent", {false});
	settle([&aide] { return !aide.connection().present && !aide.episode().has_value(); }, status);
	peer.call("setPresent", {true});
	settle([&aide, &withOtel] { return aide.connection().ready && aide.episode() == withOtel; }, status);

	const int connectionsBefore = peer.call("connections").toArray().size();
	peer.call("setHelloEpisode");
	peer.call("closeApp");
	settle([&aide] { return aide.connection().socket == AideConnection::Connecting && !aide.episode().has_value(); }, status);
	aide.reconnect();
	settle([&peer, connectionsBefore] { return peer.call("connections").toArray().size() > connectionsBefore; }, status);
	settle(ready, status);
	CHECK(!aide.episode().has_value() && !aide.connection().episode.has_value());

	// `close` ends the link for good.
	aide.close();
	CHECK(aide.connection().socket == AideConnection::Closed && !aide.connection().ready);
	settle([&peer] { return !peer.call("connections").toArray().last().toObject().value("closeCode").isNull(); });
	idle(300);
	CHECK(peer.call("connections").toArray().size() == connectionsBefore + 1);
	CHECK(errors.size() == 1);

	std::puts("PASS client: a changed registration, kept and ended subscriptions, unwatched events, a late pull, "
		"what an actuator throws, too large, paused and gone, retry and discard, close");
	return 0;
}
