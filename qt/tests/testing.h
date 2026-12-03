// What both tests share: a check that says where it failed, and a wait that
// runs the event loop.

#pragma once

#include <QCoreApplication>
#include <QElapsedTimer>
#include <QEventLoop>
#include <QJsonDocument>
#include <QJsonObject>
#include <QJsonValue>
#include <cstdio>
#include <cstdlib>
#include <functional>

#define CHECK(condition) \
	do { \
		if (!(condition)) { \
			std::fprintf(stderr, "%s:%d: CHECK failed: %s\n", __FILE__, __LINE__, #condition); \
			std::exit(1); \
		} \
	} while (false)

// Runs the event loop until `done`, for at most ten seconds.
inline void settle(const std::function<bool()>& done, const std::function<QString()>& saying = {})
{
	QElapsedTimer waited;
	waited.start();
	while (!done())
	{
		if (waited.elapsed() > 10'000)
		{
			std::fprintf(stderr, "nothing arrived for 10 seconds%s%s\n", saying ? "; the link says: " : "",
				saying ? qPrintable(saying()) : "");
			std::exit(1);
		}
		QCoreApplication::processEvents(QEventLoop::AllEvents | QEventLoop::WaitForMoreEvents, 5);
	}
}

// Runs the event loop for `milliseconds`.
inline void idle(int milliseconds)
{
	QElapsedTimer waited;
	waited.start();
	while (waited.elapsed() < milliseconds)
	{
		QCoreApplication::processEvents(QEventLoop::AllEvents | QEventLoop::WaitForMoreEvents, 5);
	}
}

inline QJsonObject json(const char* text)
{
	const QJsonDocument document = QJsonDocument::fromJson(text);
	CHECK(document.isObject());
	return document.object();
}
