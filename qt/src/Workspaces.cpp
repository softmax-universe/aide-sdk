#include "softmax_aide/Workspaces.h"

#include <QDir>
#include <QFile>
#include <QJsonDocument>
#include <QJsonObject>
#include <QRegularExpression>
#include <QStringList>

namespace softmax::aide {

namespace {

QString stripYamlComment(const QString& text)
{
	QChar quote;
	for (qsizetype i = 0; i < text.size(); ++i)
	{
		const QChar ch = text.at(i);
		if (quote == QLatin1Char('\''))
		{
			if (ch == QLatin1Char('\''))
			{
				if (i + 1 < text.size() && text.at(i + 1) == QLatin1Char('\'')) { ++i; }
				else { quote = QChar(); }
			}
		}
		else if (quote == QLatin1Char('"'))
		{
			if (ch == QLatin1Char('\\')) { ++i; }
			else if (ch == QLatin1Char('"')) { quote = QChar(); }
		}
		else
		{
			if (ch == QLatin1Char('\'') || ch == QLatin1Char('"')) { quote = ch; }
			else if (ch == QLatin1Char('#') && (i == 0 || text.at(i - 1).isSpace())) { return text.left(i).trimmed(); }
		}
	}
	return text.trimmed();
}

QString unquoted(const QString& text)
{
	const QString trimmed = stripYamlComment(text).trimmed();
	if (trimmed.size() >= 2 && trimmed.front() == QLatin1Char('\'') && trimmed.back() == QLatin1Char('\''))
	{
		return trimmed.mid(1, trimmed.size() - 2).replace(QLatin1String("''"), QLatin1String("'"));
	}
	if (trimmed.size() >= 2 && trimmed.front() == QLatin1Char('"') && trimmed.back() == QLatin1Char('"'))
	{
		return trimmed.mid(1, trimmed.size() - 2);
	}
	return trimmed;
}

} // namespace

bool Workspace::stopped() const
{
	return status == QLatin1String("stopping") || status == QLatin1String("stopped")
		|| status == QLatin1String("suspended");
}

QString softmaxServer()
{
	QString server = qEnvironmentVariable("SOFTMAX_API_URL", DefaultServer);
	while (server.endsWith(QLatin1Char('/'))) { server.chop(1); }
	return server;
}

QString savedCredential(const QString& credentials, const QString& server)
{
	bool inTokens = false;
	const QStringList lines = credentials.split(QLatin1Char('\n'));
	for (QString line : lines)
	{
		if (line.endsWith(QLatin1Char('\r'))) { line.chop(1); }
		const QString trimmed = line.trimmed();
		if (trimmed.isEmpty() || trimmed.startsWith(QLatin1Char('#'))) { continue; }
		if (line.front() != QLatin1Char(' ') && line.front() != QLatin1Char('\t'))
		{
			inTokens = trimmed == QLatin1String("tokens:");
			continue;
		}
		const auto separator = line.indexOf(QLatin1String(": "));
		if (inTokens && separator > 0 && unquoted(line.left(separator)) == server)
		{
			return unquoted(line.mid(separator + 2));
		}
	}
	return {};
}

QString credentialsFile()
{
	const QString configured = qEnvironmentVariable("SOFTMAX_CONFIG_DIR");
	const QDir directory(configured.isEmpty() ? QDir::home().filePath(QStringLiteral(".softmax")) : configured);
	return directory.filePath(QStringLiteral("credentials.yaml"));
}

QString softmaxCredential(const QString& server)
{
	const QString fromEnvironment = qEnvironmentVariable("SOFTMAX_TOKEN");
	if (!fromEnvironment.isEmpty()) { return fromEnvironment; }
	QFile file(credentialsFile());
	if (!file.open(QIODevice::ReadOnly)) { return {}; }
	return savedCredential(QString::fromUtf8(file.readAll()), server);
}

bool usableSegment(const QString& id)
{
	static const QRegularExpression usable(QStringLiteral("\\A[A-Za-z0-9_-]+\\z"));
	return usable.match(id).hasMatch();
}

WorkspaceAnswer workspaceOf(int status, const QByteArray& body)
{
	WorkspaceAnswer answer;
	if (status == 401 || status == 403)
	{
		answer.outcome = WorkspaceAnswer::SignedOut;
		answer.message = QStringLiteral("Not signed in to Softmax");
		return answer;
	}
	if (status < 200 || status > 299)
	{
		answer.message = QStringLiteral("Softmax answered %1: %2").arg(status).arg(QString::fromUtf8(body.left(300)));
		return answer;
	}
	if (body.trimmed() == "null")
	{
		// The account has no workspace. QJsonDocument reads only objects and arrays.
		answer.outcome = WorkspaceAnswer::None;
		return answer;
	}
	QJsonParseError parsed;
	const QJsonDocument document = QJsonDocument::fromJson(body, &parsed);
	if (parsed.error != QJsonParseError::NoError || !document.isObject())
	{
		answer.message = QStringLiteral("Softmax sent an unreadable workspace");
		return answer;
	}
	const QJsonObject record = document.object();
	answer.workspace.id = record.value(QLatin1String("provisioning_id")).toString();
	answer.workspace.playerId = record.value(QLatin1String("player_id")).toString();
	answer.workspace.status = record.value(QLatin1String("status")).toString();
	if (!usableSegment(answer.workspace.id) || !usableSegment(answer.workspace.playerId))
	{
		answer.message = QStringLiteral("Softmax sent an unusable identifier");
		return answer;
	}
	answer.outcome = WorkspaceAnswer::Found;
	return answer;
}

QUrl lookupUrl(const QString& server)
{
	return QUrl(server + QStringLiteral("/observatory/v2/hermes"));
}

QUrl resumeUrl(const QString& server, const Workspace& workspace)
{
	if (!usableSegment(workspace.playerId)) { return {}; }
	return QUrl(server + QStringLiteral("/observatory/v2/cogents/") + workspace.playerId
		+ QStringLiteral("/hermes/lifecycle"));
}

QUrl socketUrl(const QString& server, const QString& workspaceId, const QString& relay)
{
	if (!usableSegment(workspaceId)) { return {}; }
	QString base = relay;
	while (base.endsWith(QLatin1Char('/'))) { base.chop(1); }
	if (base.isEmpty()) { base = server + QStringLiteral("/observatory"); }
	// http becomes ws and https becomes wss.
	if (base.startsWith(QLatin1String("http://")) || base.startsWith(QLatin1String("https://")))
	{
		base = QStringLiteral("ws") + base.mid(4);
	}
	if (!base.startsWith(QLatin1String("ws://")) && !base.startsWith(QLatin1String("wss://"))) { return {}; }
	return QUrl(base + QStringLiteral("/v2/workspaces/") + workspaceId + QStringLiteral("/aide/2/frontend"));
}

} // namespace softmax::aide
