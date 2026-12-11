// Signing in to Softmax from a Qt program. The RFC 8628 Device Code flow and
// automatic token refresh are not written again here: this runs
// `softmax-sign-in`, the program the Rust crate builds and the npm package
// installs, which saves the credential where `softmaxCredential()` reads it.
// Nothing here blocks.
//
// An `Aide` that was refused for want of a credential asks for it again by
// itself, so a sign-in that finishes needs no telling to it.

#pragma once

#include <QObject>
#include <QProcess>
#include <QString>
#include <QStringList>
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

	// Starts a sign-in (or silent refresh if an expired refreshable session is
	// saved) and returns at once. `finished` follows, also when the program
	// could not be run. One sign-in runs at a time: a start during one is
	// ignored.
	void start(const Options& options);
	void start() { start(Options{}); }
	// Starts a non-blocking silent token refresh (`--refresh`) without
	// prompting. `finished(true, "")` when valid/refreshed, else
	// `finished(false, error)` when interactive sign-in is required.
	void startRefresh(const Options& options);
	void startRefresh() { startRefresh(Options{}); }
	bool running() const { return m_running; }
	// The Device Code user_code, once known during interactive sign-in.
	QString userCode() const { return m_userCode; }
	// Gives up a sign-in that has not ended, as when its window is closed.
	// `finished(false, …)` follows.
	void cancel();

signals:
	// The verification page: show it, in case the browser did not open.
	void urlReady(const QUrl& url);
	// The Device Code user_code to enter or confirm in the browser.
	void userCodeReady(const QString& userCode);
	// With `signedIn`, the credential is saved and `softmaxCredential()` has
	// it. Without, `error` says why.
	void finished(bool signedIn, const QString& error);

private:
	void startWithArgs(const Options& options, const QStringList& args);
	void consumeLine(const QByteArray& rawLine);
	void end(bool signedIn, const QString& error);

	QProcess m_process;
	QByteArray m_said;
	QString m_userCode;
	QStringList m_errors;
	bool m_running = false;
	bool m_urlKnown = false;
};

} // namespace softmax::aide
