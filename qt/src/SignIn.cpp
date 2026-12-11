#include "softmax_aide/SignIn.h"

#include <QCoreApplication>
#include <QDir>
#include <QFileInfo>
#include <QStandardPaths>
#include <QTimer>

namespace softmax::aide {

QString signInProgram()
{
	const QString named = qEnvironmentVariable("SOFTMAX_SIGN_IN");
	if (!named.isEmpty()) { return named; }
	const QString name = QStringLiteral("softmax-sign-in");
	const QString beside = QStandardPaths::findExecutable(name, {QCoreApplication::applicationDirPath()});
	return beside.isEmpty() ? QStandardPaths::findExecutable(name) : beside;
}

SignIn::SignIn(QObject* parent) : QObject(parent)
{
	// What the program says in refusing is the reason given to the person.
	m_process.setProcessChannelMode(QProcess::MergedChannels);
	connect(&m_process, &QProcess::readyReadStandardOutput, this, [this] {
		m_said += m_process.readAllStandardOutput();
		while (true)
		{
			const auto newline = m_said.indexOf('\n');
			if (newline < 0) { break; }
			const QByteArray line = m_said.left(newline);
			m_said.remove(0, newline + 1);
			consumeLine(line);
		}
	});
	connect(&m_process, &QProcess::errorOccurred, this, [this](QProcess::ProcessError error) {
		if (error == QProcess::FailedToStart) { end(false, QStringLiteral("Couldn't run %1").arg(m_process.program())); }
	});
	connect(&m_process, qOverload<int, QProcess::ExitStatus>(&QProcess::finished), this,
		[this](int code, QProcess::ExitStatus status) {
			m_said += m_process.readAllStandardOutput();
			for (const QByteArray& line : m_said.split('\n')) { consumeLine(line); }
			m_said.clear();
			const bool signedIn = status == QProcess::NormalExit && code == 0;
			const QString error = m_errors.join(QLatin1Char('\n')).trimmed();
			end(signedIn, signedIn ? QString() : error.isEmpty() ? QStringLiteral("The sign-in failed") : error);
		});
}

SignIn::~SignIn()
{
	m_running = false;
	m_process.disconnect(this);
	if (m_process.state() != QProcess::NotRunning)
	{
		m_process.kill();
		m_process.waitForFinished(1000);
	}
}

void SignIn::consumeLine(const QByteArray& rawLine)
{
	const QByteArray line = rawLine.trimmed();
	if (line.isEmpty()) { return; }
	// When interactive sign-in is required, line 1 is the verification URL and
	// line 2 is `Code: <user_code>`.
	if (!m_urlKnown && line.startsWith("http"))
	{
		m_urlKnown = true;
		emit urlReady(QUrl(QString::fromUtf8(line)));
	}
	else if (m_userCode.isEmpty() && line.startsWith("Code: "))
	{
		m_userCode = QString::fromUtf8(line.mid(6)).trimmed();
		emit userCodeReady(m_userCode);
	}
	else if (line == "Signed in to Softmax.")
	{
		// Success status line; not an error.
	}
	else
	{
		m_errors.append(QString::fromUtf8(line));
	}
}

void SignIn::start(const Options& options)
{
	startWithArgs(options, options.openBrowser ? QStringList() : QStringList{QStringLiteral("--no-browser")});
}

void SignIn::startRefresh(const Options& options)
{
	startWithArgs(options, QStringList{QStringLiteral("--refresh")});
}

void SignIn::startWithArgs(const Options& options, const QStringList& args)
{
	if (m_running) { return; }
	m_running = true;
	m_urlKnown = false;
	m_said.clear();
	m_userCode.clear();
	m_errors.clear();
	if (options.program.isEmpty() || !QFileInfo(options.program).isFile())
	{
		// After this call returns, as every other ending is.
		QTimer::singleShot(0, this, [this] {
			end(false, QStringLiteral("The softmax-sign-in program was not found. Put it beside this program or on "
									  "the PATH, or name it in SOFTMAX_SIGN_IN."));
		});
		return;
	}
	QProcessEnvironment environment = QProcessEnvironment::systemEnvironment();
	environment.insert(QStringLiteral("SOFTMAX_API_URL"), options.server);
	m_process.setProcessEnvironment(environment);
	m_process.start(options.program, args);
}

void SignIn::cancel()
{
	if (!m_running) { return; }
	// Not running any more, so the program's own ending says nothing.
	m_running = false;
	if (m_process.state() != QProcess::NotRunning)
	{
		m_process.kill();
		m_process.waitForFinished(1000);
	}
	emit finished(false, QStringLiteral("The sign-in was cancelled"));
}

void SignIn::end(bool signedIn, const QString& error)
{
	if (!m_running) { return; }
	m_running = false;
	emit finished(signedIn, error);
}

} // namespace softmax::aide
