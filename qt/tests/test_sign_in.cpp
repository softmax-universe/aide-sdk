// Signing in against the stand-in Softmax + Identity server every client's
// sign-in tests use (`tests/system/softmax-stand-in.mjs`): RFC 8628 Device
// Code authorization, user code reporting, silent refresh of expired tokens,
// cancellation, and shared credential storage. The real softmax.com,
// identity.softmax.com, and real credentials file are never touched.
//
// Needs Node 24, and `npm ci` and `npm run build` at the repository root: the
// sign-in program run is the npm package's. SOFTMAX_SIGN_IN names another to
// test with, such as the Rust crate's.

#include <QDir>
#include <QFile>
#include <QNetworkAccessManager>
#include <QNetworkReply>
#include <QProcess>
#include <QTemporaryDir>

#include "softmax_aide/SignIn.h"
#include "testing.h"

using namespace softmax::aide;

namespace {

struct Ending
{
	bool ended = false;
	bool signedIn = false;
	QString error;
	QUrl url;
	QString userCode;
};

// Records what a sign-in says.
void watch(SignIn& signIn, Ending& ending)
{
	QObject::connect(&signIn, &SignIn::urlReady, [&ending](const QUrl& url) { ending.url = url; });
	QObject::connect(&signIn, &SignIn::userCodeReady, [&ending](const QString& code) { ending.userCode = code; });
	QObject::connect(&signIn, &SignIn::finished, [&ending](bool signedIn, const QString& error) {
		ending.ended = true;
		ending.signedIn = signedIn;
		ending.error = error;
	});
}

} // namespace

int main(int argc, char** argv)
{
	QCoreApplication application(argc, argv);
	const QDir root(SDK_ROOT);
	QString program = qEnvironmentVariable("SOFTMAX_SIGN_IN");
	if (program.isEmpty())
	{
		program = root.filePath("dist/sign-in-cli.js");
		if (!QFile::exists(program))
		{
			std::fprintf(stderr, "The sign-in program is not built: run `npm ci && npm run build` in %s\n",
				qPrintable(root.absolutePath()));
			return 1;
		}
		// npm marks it executable when it installs the package.
		QFile::setPermissions(program, QFile::permissions(program) | QFile::ExeOwner);
	}

	QProcess standIn;
	standIn.start("node", {root.filePath("tests/system/softmax-stand-in.mjs")});
	CHECK(standIn.waitForStarted());
	settle([&standIn] { return standIn.canReadLine(); });
	const QJsonObject said = QJsonDocument::fromJson(standIn.readLine()).object();
	const QString server = said.value("server").toString();
	const QString issuer = said.value("issuer").toString();
	const QString seedRefresh = said.value("refreshToken").toString();
	CHECK(server.endsWith("/api"));
	CHECK(issuer.startsWith("http://127.0.0.1:"));

	QTemporaryDir scratch;
	qunsetenv("SOFTMAX_TOKEN");
	qputenv("SOFTMAX_CONFIG_DIR", scratch.path().toUtf8());
	qputenv("SOFTMAX_IDENTITY_ISSUER", issuer.toUtf8());
	CHECK(softmaxCredential(server).isEmpty());
	QNetworkAccessManager browser;

	{
		SignIn signIn;
		Ending ending;
		watch(signIn, ending);
		signIn.start({server, false, program});
		CHECK(signIn.running());
		signIn.start({server, false, program}); // Ignored: one runs already.
		settle([&ending] { return (ending.url.isValid() && !ending.userCode.isEmpty()) || ending.ended; },
			[&ending] { return ending.error; });
		CHECK(ending.url.toString().startsWith(issuer + "/device?user_code="));
		CHECK(ending.userCode.startsWith("SOFT-"));
		CHECK(signIn.userCode() == ending.userCode);
		// The browser: visiting the verification page approves the device code.
		QNetworkReply* page = browser.get(QNetworkRequest(ending.url));
		settle([&ending] { return ending.ended; }, [&ending] { return ending.error; });
		CHECK(ending.signedIn);
		CHECK(ending.error.isEmpty());
		CHECK(!signIn.running());
		settle([page] { return page->isFinished(); });
		CHECK(page->readAll().contains("Signed in to Softmax"));
		page->deleteLater();
		// What it saved is what this client, and so an `Aide`, reads.
		CHECK(softmaxCredential(server) == said.value("token").toString());
		CHECK(softmaxCredential("https://softmax.com/api").isEmpty());
#ifdef Q_OS_UNIX
		CHECK(QFile::permissions(credentialsFile()) == (QFile::ReadOwner | QFile::WriteOwner | QFile::ReadUser | QFile::WriteUser));
#endif
	}

	{
		// Expired refreshable session refreshes silently without prompting a URL.
		QFile creds(credentialsFile());
		CHECK(creds.open(QIODevice::WriteOnly | QIODevice::Truncate));
		const QString expiredYaml = QStringLiteral(
			"tokens:\n"
			"  '%1': 'expired-access'\n"
			"oauth_sessions:\n"
			"  '%1':\n"
			"    access_token: 'expired-access'\n"
			"    refresh_token: '%2'\n"
			"    expires_at: 1000\n"
			"    issuer: '%3'\n"
			"    client_id: 'softmax-cli'\n"
			"    resource: 'https://softmax.com/api'\n")
										.arg(server, seedRefresh, issuer);
		creds.write(expiredYaml.toUtf8());
		creds.close();

		SignIn signIn;
		Ending ending;
		watch(signIn, ending);
		signIn.startRefresh({server, false, program});
		settle([&ending] { return ending.ended; }, [&ending] { return ending.error; });
		CHECK(ending.signedIn);
		CHECK(!ending.url.isValid());
		const QString refreshed = softmaxCredential(server);
		CHECK(!refreshed.isEmpty() && refreshed != "expired-access");
	}

	{
		// A sign-in given up stops cleanly, and another can follow.
		SignIn signIn;
		Ending ending;
		watch(signIn, ending);
		signIn.start({server, false, program});
		settle([&ending] { return ending.url.isValid() || ending.ended; }, [&ending] { return ending.error; });
		CHECK(ending.url.toString().startsWith(issuer + "/device?user_code="));
		signIn.cancel();
		CHECK(ending.ended && !ending.signedIn && ending.error.contains("cancelled"));

		ending = {};
		signIn.start({server, false, program});
		settle([&ending] { return ending.url.isValid() || ending.ended; }, [&ending] { return ending.error; });
		CHECK(ending.url.isValid());
	}

	{
		SignIn signIn;
		Ending ending;
		watch(signIn, ending);
		signIn.start({server, false, scratch.filePath("nothing-here")});
		CHECK(!ending.ended);
		settle([&ending] { return ending.ended; });
		CHECK(!ending.signedIn && ending.error.contains("not found"));
	}

	standIn.kill();
	standIn.waitForFinished();
	std::printf("PASS sign-in: device code, user code, silent refresh, credential saved and read, cancellation\n");
	return 0;
}
