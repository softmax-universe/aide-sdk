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
		const auto newline = m_said.indexOf('\n');
		if (m_urlKnown || newline < 0) { return; }
		// The program's first line is the sign-in page.
		const QByteArray first = m_said.left(newline).trimmed();
		if (!first.startsWith("http")) { return; }
		m_urlKnown = true;
		m_said.remove(0, newline + 1);
		emit urlReady(QUrl(QString::fromUtf8(first)));
	});
	connect(&m_process, &QProcess::errorOccurred, this, [this](QProcess::ProcessError error) {
		if (error == QProcess::FailedToStart) { end(false, QStringLiteral("Couldn't run %1").arg(m_process.program())); }
	});
	connect(&m_process, qOverload<int, QProcess::ExitStatus>(&QProcess::finished), this,
		[this](int code, QProcess::ExitStatus status) {
			m_said += m_process.readAllStandardOutput();
			const QString said = QString::fromUtf8(m_said).trimmed();
			const bool signedIn = status == QProcess::NormalExit && code == 0;
			end(signedIn, signedIn ? QString() : said.isEmpty() ? QStringLiteral("The sign-in failed") : said);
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

void SignIn::start(const Options& options)
{
	if (m_running) { return; }
	m_running = true;
	m_urlKnown = false;
	m_said.clear();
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
	m_process.start(options.program, options.openBrowser ? QStringList() : QStringList{QStringLiteral("--no-browser")});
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
