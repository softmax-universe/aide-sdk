// Signing in to Softmax from a Qt program. The browser sign-in is not written
// again here: this runs `softmax-sign-in`, the program the Rust crate builds
// and the npm package installs, which saves the credential where
// `softmaxCredential()` reads it. Nothing here blocks.
//
// An `Aide` that was refused for want of a credential asks for it again by
// itself, so a sign-in that finishes needs no telling to it.

#pragma once

#include <QObject>
#include <QProcess>
#include <QString>
#include <QUrl>

#include "softmax_aide/Workspaces.h"

namespace softmax::aide {

// The `softmax-sign-in` program to run: the one SOFTMAX_SIGN_IN names, else
// one beside the application, else one on the PATH. Empty without any.
QString signInProgram();

class SignIn : public QObject
{
	Q_OBJECT

public:
	struct Options
	{
		// The API server to sign in to.
		QString server = softmaxServer();
		// False to leave opening the page to the application, from `urlReady`.
		bool openBrowser = true;
		QString program = signInProgram();
	};

	explicit SignIn(QObject* parent = nullptr);
	// Gives up a sign-in that has not ended.
	~SignIn() override;

	// Starts a browser sign-in and returns at once. `finished` follows, also
	// when the program could not be run. One sign-in runs at a time: a start
	// during one is ignored.
	void start(const Options& options);
	void start() { start(Options{}); }
	bool running() const { return m_running; }
	// Gives up a sign-in that has not ended, as when its window is closed.
	// `finished(false, …)` follows.
	void cancel();

signals:
	// The sign-in page: show it, in case the browser did not open.
	void urlReady(const QUrl& url);
	// With `signedIn`, the credential is saved and `softmaxCredential()` has
	// it. Without, `error` says why.
	void finished(bool signedIn, const QString& error);

private:
	void end(bool signedIn, const QString& error);

	QProcess m_process;
	QByteArray m_said;
	bool m_running = false;
	bool m_urlKnown = false;
};

} // namespace softmax::aide
