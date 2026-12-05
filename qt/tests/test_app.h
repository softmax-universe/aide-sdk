// The conventional test app (tests/system/README.md), written with the Qt
// client. Every client's test has one like it: it registers what the peer's
// `testRegistration` lists and does what the cogent asks through its
// actuators, so it needs no knowledge of the script that drives it.

#pragma once

#include <QJsonArray>
#include <memory>

#include "softmax_aide/Aide.h"

namespace softmax::aide {

// What the test app is to the cogent. `relay` is the peer's address.
inline AideOptions testAppOptions(const QString& relay)
{
	AideOptions options;
	options.app = {"aide_test_app", "AIDE test app", {}, "test"};
	options.coworld = {"cow_test", "league_test"};
	options.guide = "A test app. Its sensors and actuators exist to exercise an AIDE 2 client.";
	// A relay and a workspace id: nothing is asked of Softmax.
	options.relay = relay;
	options.workspaceId = "ws_test";
	// The first connection carries a credential the peer does not take; the ones after it carry the right one.
	options.credential = [asked = std::make_shared<int>(0)] {
		return (*asked)++ ? QStringLiteral("test-credential") : QStringLiteral("wrong-credential");
	};
	return options;
}

inline bool whole(const QJsonValue& value)
{
	return value.isDouble() && value.toDouble() == static_cast<qint64>(value.toDouble());
}

inline void registerTestApp(Aide& aide)
{
	const QJsonObject integer{{"type", "integer"}};
	const auto count = std::make_shared<int>(0);
	const auto clicked = std::make_shared<int>(0);
	AideChat* chat = aide.chat();

	aide.addSensor({"counter", "A number the cogent sets with set_counter.",
		AideSubscribe::state(100, [count] { return QJsonObject{{"count", *count}}; }), {},
		{{"type", "object"}, {"properties", QJsonObject{{"count", integer}}}, {"required", QJsonArray{"count"}}}});
	aide.addSensor({"clicks", "One event for each click the cogent asks for with click.",
		AideSubscribe::events(100, 8), {}, {}});
	aide.addSensor({"document", "Some lines of a document.", {}, AidePull::now({}, [](const QJsonValue& args) -> AideResult {
		const QJsonValue from = args.toObject().value("from"), to = args.toObject().value("to");
		if (!whole(from) || !whole(to) || from.toDouble() < 1 || to.toDouble() < from.toDouble())
		{
			return AideResult::refused("invalid", "from and to must be whole numbers with 1 <= from <= to.");
		}
		QJsonArray lines;
		for (int line = from.toInt(); line <= to.toInt(); ++line) { lines.append(QStringLiteral("line %1").arg(line)); }
		return QJsonObject{{"lines", lines}};
	}), {}});
	aide.addSensor({"board", "The size of a board, pushed; one row of it, pulled.",
		AideSubscribe::state(100, [] { return QJsonObject{{"size", 3}}; }),
		AidePull::now({}, [](const QJsonValue& args) -> AideResult {
			const QJsonValue row = args.toObject().value("row");
			if (!whole(row) || row.toInt() < 1 || row.toInt() > 3) { return AideResult::refused("invalid", "row must be 1, 2 or 3."); }
			return QJsonObject{{"row", row.toInt()}, {"cells", QJsonArray{row.toInt(), row.toInt() * 2, row.toInt() * 3}}};
		}), {}});
	aide.addSensor({"chat_seen", "The chat as this app has it.", {}, AidePull::now({}, [chat](const QJsonValue&) -> AideResult {
		QJsonArray messages;
		for (const AideMessage& message : chat->messages())
		{
			QJsonObject seen{{"seq", message.seq}, {"role", message.role}, {"text", message.text}};
			if (message.asks) { seen.insert("asks", true); }
			messages.append(seen);
		}
		const QString activity = chat->state().activity;
		return QJsonObject{{"messages", messages}, {"busy", chat->state().busy},
			{"activity", activity.isEmpty() ? QJsonValue(QJsonValue::Null) : QJsonValue(activity)}};
	}), {}});

	aide.addActuator({"echo", "Returns its arguments.", {}, {}, [](const QJsonValue& args) { return AideResult(args); }});
	aide.addActuator({"refuse", "Refuses with the kind asked for.", {}, {}, [](const QJsonValue& args) {
		const QString kind = args.toObject().value("kind").toString();
		return AideResult::refused(kind, QStringLiteral("Refused as %1.").arg(kind),
			kind == "busy" ? QJsonObject{{"retry_after_ms", 500}} : QJsonObject());
	}});
	aide.addActuator({"set_counter", "Sets the counter.", {}, {}, [&aide, count](const QJsonValue& args) {
		*count = args.toObject().value("count").toInt();
		aide.sensorChanged("counter");
		return AideResult();
	}});
	aide.addActuator({"click", "Emits clicks.", {}, {}, [&aide, clicked](const QJsonValue& args) {
		for (int index = args.toObject().value("times").toInt(); index > 0; --index)
		{
			aide.sensorEvent("clicks", QJsonObject{{"n", ++*clicked}});
		}
		return AideResult();
	}});
	// Answered at once: the message is delivered, and delivered again, behind the answer.
	aide.addActuator({"say", "Sends a chat message as the person.", {}, {}, [chat](const QJsonValue& args) {
		chat->send(args.toObject().value("text").toString(), args.toObject().value("context").toObject());
		return AideResult();
	}});
	aide.addActuator({"cancel", "Cancels the cogent's work as the person.", {}, {}, [chat](const QJsonValue&) {
		chat->cancel();
		return AideResult();
	}});

	// A question from the cogent is answered by the person's next message.
	QObject::connect(chat, &AideChat::messageAdded, chat, [chat](const AideMessage& message) {
		if (message.role == "cogent" && message.asks) { chat->send("answer: " + message.text); }
	});
}

} // namespace softmax::aide
